const pool = require('../config/db').promise();
const { id, cents, appointment, overlaps } = require('../helpers/serviceValidation');

async function transaction(action) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    // Shared with checkout and admin status changes: always lock the schedule first.
    await connection.execute('SELECT id FROM services ORDER BY id FOR UPDATE');
    const value = await action(connection);
    await connection.commit();
    return value;
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}

async function get(paymentId, userId) {
  const [rows] = await pool.execute('SELECT * FROM payments WHERE payment_id=?', [id(paymentId)]);
  if (!rows.length) return null;
  const [bookings] = await pool.execute(`SELECT b.*, s.name AS service_name, s.is_active, p.name AS pet_name, p.owner_id
    FROM service_booking b JOIN services s ON s.id=b.service_id JOIN pets p ON p.id=b.pets_id
    WHERE b.payment_id=? ORDER BY b.booking_id`, [id(paymentId)]);
  if (userId !== undefined && (!bookings.length || bookings.some(row => row.user_id !== userId))) return null;
  return { ...rows[0], bookings };
}

async function list(userId) {
  const [rows] = await pool.execute(`SELECT p.*, COUNT(b.booking_id) AS booking_count, MIN(b.start_at) AS first_appointment
    FROM payments p JOIN service_booking b ON b.payment_id=p.payment_id
    GROUP BY p.payment_id HAVING MIN(b.user_id)=? AND MAX(b.user_id)=? ORDER BY p.payment_id DESC`, [userId,userId]);
  return rows;
}

async function bindReference(paymentId, reference) {
  if (typeof reference !== 'string' || !reference.startsWith('cs_test_')) throw new Error('Invalid test checkout reference.');
  const [result] = await pool.execute('UPDATE payments SET provider_reference=? WHERE payment_id=? AND (provider_reference IS NULL OR provider_reference=?)', [reference,id(paymentId),reference]);
  if (result.affectedRows) return reference;
  const [rows]=await pool.execute('SELECT provider_reference FROM payments WHERE payment_id=?',[id(paymentId)]);
  if (!rows[0]?.provider_reference) throw new Error('Payment not found.');
  // A concurrent request has already bound the only Session that may be
  // returned to the customer. Always reuse that canonical reference.
  return rows[0].provider_reference;
}

async function settle(paymentId, session, paidAt) {
  return transaction(async connection => {
    const [rows] = await connection.execute('SELECT * FROM payments WHERE payment_id=? FOR UPDATE', [id(paymentId)]);
    const payment = rows[0];
    if (!payment) throw new Error('Unknown payment.');
    if (payment.provider_reference && payment.provider_reference !== session.id) throw new Error('Checkout reference mismatch.');
    if (session.client_reference_id !== String(payment.payment_id)) throw new Error('Payment identity mismatch.');
    if (session.livemode !== false || session.mode !== 'payment' || session.payment_status !== 'paid' || session.currency !== 'sgd' || session.amount_total !== cents(payment.amount)) throw new Error('Payment verification mismatch.');
    if (['paid','refunded'].includes(payment.payment_status)) return false;
    const [bookings] = await connection.execute('SELECT * FROM service_booking WHERE payment_id=? ORDER BY booking_id FOR UPDATE', [payment.payment_id]);
    if (!bookings.length || new Set(bookings.map(row=>row.user_id)).size !== 1 || bookings.some(row=>row.status !== 'pending') || bookings.reduce((total,row)=>total+cents(row.price),0) !== cents(payment.amount)) throw new Error('Payment booking group needs reconciliation.');
    await connection.execute("UPDATE payments SET payment_status='paid',provider_reference=?,payment_date=? WHERE payment_id=?", [session.id,paidAt,payment.payment_id]);
    await connection.execute("UPDATE service_booking SET status='confirmed' WHERE payment_id=? AND status='pending'", [payment.payment_id]);
    return true;
  });
}

async function markFailed(paymentId, sessionId) {
  await pool.execute("UPDATE payments SET payment_status='failed' WHERE payment_id=? AND (provider_reference=? OR provider_reference IS NULL) AND payment_status IN ('pending','failed')", [id(paymentId),sessionId]);
}

async function release(paymentId, sessionId) {
  return transaction(async connection => {
    const [rows] = await connection.execute('SELECT * FROM payments WHERE payment_id=? FOR UPDATE', [id(paymentId)]);
    const payment = rows[0];
    if (!payment || ['paid','refunded'].includes(payment.payment_status)) return false;
    if (payment.provider_reference && payment.provider_reference !== sessionId) throw new Error('Checkout reference mismatch.');
    await connection.execute("UPDATE payments SET payment_status='failed',provider_reference=COALESCE(provider_reference,?) WHERE payment_id=?", [sessionId,payment.payment_id]);
    await connection.execute("UPDATE service_booking SET status='cancelled' WHERE payment_id=? AND status='pending'", [payment.payment_id]);
    return true;
  });
}

async function retry(paymentId, userId) {
  return transaction(async connection => {
    await connection.execute('SELECT id FROM users WHERE id=? FOR UPDATE', [userId]);
    const [payments] = await connection.execute('SELECT * FROM payments WHERE payment_id=? FOR UPDATE',[id(paymentId)]);
    if (!payments.length || payments[0].payment_status !== 'failed') throw new Error('This payment is not eligible for a new attempt.');
    const [bookings] = await connection.execute('SELECT * FROM service_booking WHERE payment_id=? ORDER BY booking_id FOR UPDATE',[id(paymentId)]);
    if (!bookings.length || bookings.some(row=>row.user_id!==userId || row.status!=='cancelled')) throw new Error('This checkout was already retried or is not yours. Review My Payments.');
    const planned = [];
    for (const booking of bookings) {
      const [pets] = await connection.execute('SELECT id FROM pets WHERE id=? AND owner_id=? FOR UPDATE',[booking.pets_id,userId]);
      const [services] = await connection.execute('SELECT is_active FROM services WHERE id=?',[booking.service_id]);
      if (!pets.length || !services[0]?.is_active) throw new Error('A pet or service is no longer available.');
      const duration = (new Date(booking.end_at.replace(' ','T')+'+08:00') - new Date(booking.start_at.replace(' ','T')+'+08:00'))/60000;
      const slot = appointment(booking.start_at.slice(0,16).replace(' ','T'),duration);
      if (new Date(slot.start.replace(' ','T')+'+08:00').getTime() < Date.now()+32*60000) throw new Error('Choose an appointment at least 32 minutes away to allow time for payment.');
      if (planned.some(other=>overlaps(other,slot))) throw new Error('The appointments overlap.');
      // The schedule lock protects empty ranges as well as existing bookings.
      const [busy] = await connection.execute("SELECT booking_id FROM service_booking WHERE status <> 'cancelled' AND start_at < ? AND end_at > ? FOR UPDATE",[slot.end,slot.start]);
      if (busy.length) throw new Error('An appointment slot has been taken. Choose a new appointment through the cart.');
      planned.push(slot);
    }
    const total = bookings.reduce((sum,row)=>sum+cents(row.price),0);
    if (total !== cents(payments[0].amount)) throw new Error('Payment total mismatch.');
    const [result] = await connection.execute("INSERT INTO payments (amount,payment_method) VALUES (?,'card')",[payments[0].amount]);
    await connection.execute("UPDATE service_booking SET payment_id=?,status='pending' WHERE payment_id=?",[result.insertId,id(paymentId)]);
    return result.insertId;
  });
}

async function unresolved() {
  const [rows] = await pool.query(`SELECT p.payment_id FROM payments p WHERE p.payment_status IN ('pending','failed')
    AND EXISTS (SELECT 1 FROM service_booking b WHERE b.payment_id=p.payment_id AND b.status='pending') ORDER BY p.payment_id`);
  return rows;
}

module.exports = { get,list,bindReference,settle,markFailed,release,retry,unresolved };

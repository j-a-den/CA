const bookings = require('../models/bookingModel');

function groupBookings(rows, now = Date.now()) {
  const upcoming = [], past = [];
  for (const row of rows) {
    // MySQL returns date strings. Interpret appointment values explicitly in
    // Singapore time rather than relying on the host machine's timezone.
    const start = new Date(row.start_at.replace(' ', 'T') + '+08:00').getTime();
    const end = new Date(row.end_at.replace(' ', 'T') + '+08:00').getTime();
    const historical = ['completed','cancelled'].includes(row.status) || end <= now;
    const booking = { ...row, invoice_available: Boolean(row.invoice_available), inProgress: !historical && start <= now && end > now };
    (historical ? past : upcoming).push(booking);
  }
  upcoming.sort((a,b) => a.start_at.localeCompare(b.start_at) || a.booking_id - b.booking_id);
  past.sort((a,b) => b.start_at.localeCompare(a.start_at) || b.booking_id - a.booking_id);
  return { upcoming, past };
}

async function index(req, res) {
  const selectedStatus = req.query.status === undefined ? '' : req.query.status;
  const rows = await bookings.customerBookings(req.session.user.id, selectedStatus);
  res.set('Cache-Control', 'no-store');
  res.render('bookings', { selectedStatus, ...groupBookings(rows) });
}

module.exports = { index, groupBookings };

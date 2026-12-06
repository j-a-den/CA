const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const mysql=require('mysql2/promise');
const database='petcare_bookings_test_'+process.pid+'_'+Date.now();
process.env.DB_NAME=database;
const pool=require('../config/db');
const db=pool.promise();
const model=require('../models/bookingModel');

test('My Bookings scopes SQL and HTTP results to the customer without changing booking or payment records',async t=>{
  const config=pool.config.connectionConfig;
  const admin=await mysql.createConnection({host:config.host,user:config.user,password:config.password,multipleStatements:true});
  let server;
  try {
    await admin.query(fs.readFileSync(path.join(__dirname,'../Petcare_CA1.sql'),'utf8').replaceAll('Petcare_CA1',database));
    await admin.query(fs.readFileSync(path.join(__dirname,'../Petcare_CA2.sql'),'utf8').replace('USE Petcare_CA1;','USE `'+database+'`;'));
    await db.query("INSERT INTO services (id,name,cost,session_duration,is_active) VALUES (1,'Grooming <script>',249.99,60,0),(2,'Other customer private service',10.00,60,1)");
    await db.query(`INSERT INTO payments (payment_id,amount,payment_method,payment_status,provider_reference,payment_date) VALUES
      (1,50.20,'card','paid','cs_test_paid','2037-01-01 09:00:00'),
      (2,25.10,'card','pending',NULL,NULL),
      (3,25.10,'card','failed','cs_test_failed',NULL),
      (4,25.10,'card','refunded','cs_test_refunded','2037-01-01 09:00:00')`);
    const fixtures=[
      [1,2,2,1,'2037-02-02 10:00:00','2037-02-02 11:00:00','confirmed',1],
      [2,2,2,1,'2037-01-30 10:00:00','2037-01-30 11:00:00','completed',1],
      [3,2,2,1,'2037-02-03 10:00:00','2037-02-03 11:00:00','pending',2],
      [4,2,2,1,'2037-02-04 10:00:00','2037-02-04 11:00:00','cancelled',3],
      [5,2,2,1,'2037-01-20 10:00:00','2037-01-20 11:00:00','cancelled',4],
      [6,2,2,1,'2037-02-01 09:00:00','2037-02-01 10:00:00','confirmed',null],
      [7,3,3,2,'2037-02-02 12:00:00','2037-02-02 13:00:00','confirmed',null],
      [8,2,2,1,'2037-02-05 10:00:00','2037-02-05 11:00:00','completed',null],
      [9,2,2,1,'2037-02-06 10:00:00','2037-02-06 11:00:00','cancelled',null],
      [10,2,2,1,'2037-02-01 09:00:00','2037-02-01 11:00:00','confirmed',null]
    ];
    for(const row of fixtures) await db.execute('INSERT INTO service_booking (booking_id,user_id,pets_id,service_id,start_at,end_at,status,payment_id,price) VALUES (?,?,?,?,?,?,?,?,25.10)',row);
    const [beforeBookings]=await db.query('SELECT * FROM service_booking ORDER BY booking_id');
    const [beforePayments]=await db.query('SELECT * FROM payments ORDER BY payment_id');
    const rows=await model.customerBookings(2);
    assert.equal(rows.length,9);
    assert.ok(!rows.some(row=>row.booking_id===7));
    assert.ok(rows.every(row=>row.price==='25.10'));
    assert.equal(rows.find(row=>row.booking_id===3).invoice_available,0);
    assert.equal(rows.find(row=>row.booking_id===4).invoice_available,0);
    for(const id of [1,5,6]) assert.equal(rows.find(row=>row.booking_id===id).invoice_available,1);
    for(const status of ['confirmed','completed','cancelled']) {
      const filtered=await model.customerBookings(2,status);
      assert.ok(filtered.length>0);
      assert.ok(filtered.every(row=>row.status===status && row.booking_id!==7));
    }
    t.mock.method(Date,'now',()=>Date.parse('2037-02-01T10:00:00+08:00'));
    const app=require('../app');
    server=app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    const base='http://127.0.0.1:'+server.address().port;
    const login=async(username,password)=>{
      const response=await fetch(base+'/login',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({username,password}),redirect:'manual'});
      assert.equal(response.status,302);
      return response.headers.get('set-cookie').split(';')[0];
    };
    let response=await fetch(base+'/bookings',{redirect:'manual'});
    assert.equal(response.status,302);assert.equal(response.headers.get('location'),'/login');
    const cookie=await login('amy','user123');
    const get=url=>fetch(base+url,{headers:{cookie},redirect:'manual'});
    response=await get('/bookings?user_id=3');
    assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
    const html=await response.text();
    assert.ok(!html.includes('Other customer private service'));
    assert.ok(!html.includes('data-booking-id="7"'));
    assert.ok(html.includes('Grooming &lt;script&gt;'));
    assert.ok(!html.includes('$249.99'));
    assert.ok(html.includes('href="/invoices/1"'));
    assert.ok(!html.includes('href="/invoices/3"'));
    assert.ok(html.includes('href="/payments/2"'));
    const upcoming=html.slice(html.indexOf('<section class="mb-4" aria-labelledby="upcoming-bookings"'),html.indexOf('<section class="mb-4" aria-labelledby="past-bookings"'));
    const past=html.slice(html.indexOf('<section class="mb-4" aria-labelledby="past-bookings"'));
    for(const id of [1,3,10]) assert.ok(upcoming.includes('data-booking-id="'+id+'"'));
    for(const id of [2,4,5,6,8,9]) assert.ok(past.includes('data-booking-id="'+id+'"'));
    assert.match(upcoming,/In progress/);
    for(const status of ['confirmed','completed','cancelled']) {
      response=await get('/bookings?status='+status);assert.equal(response.status,200);
      const filteredHtml=await response.text();
      const expected=await model.customerBookings(2,status);
      assert.equal((filteredHtml.match(/data-booking-id=/g)||[]).length,expected.length);
      for(const row of expected) assert.ok(filteredHtml.includes('data-booking-id="'+row.booking_id+'"'));
    }
    for(const suffix of ['pending','paid','confirmed%27%20OR%201%3D1','confirmed&status=cancelled']) {
      response=await get('/bookings?status='+suffix);assert.equal(response.status,400);
    }
    const otherCookie=await login('ben','user123');
    response=await fetch(base+'/bookings?status=cancelled',{headers:{cookie:otherCookie}});
    assert.equal(response.status,200);
    const empty=await response.text();assert.match(empty,/No upcoming bookings match/);assert.match(empty,/No past bookings match/);
    const adminCookie=await login('admin1','admin123');
    response=await fetch(base+'/bookings',{headers:{cookie:adminCookie}});assert.equal(response.status,403);
    const [afterBookings]=await db.query('SELECT * FROM service_booking ORDER BY booking_id');
    const [afterPayments]=await db.query('SELECT * FROM payments ORDER BY payment_id');
    assert.deepEqual(afterBookings,beforeBookings);
    assert.deepEqual(afterPayments,beforePayments);
  } finally {
    if(server) await new Promise(resolve=>server.close(resolve));
    await db.end();
    if(!/^petcare_bookings_test_\d+_\d+$/.test(database)) throw new Error('Unsafe test database name');
    await admin.query('DROP DATABASE IF EXISTS `'+database+'`');
    await admin.end();
  }
});

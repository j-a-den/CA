const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const model = require('../models/bookingModel');
const { groupBookings, index } = require('../controllers/bookingController');

const row = (booking_id, status, start_at, end_at, extra = {}) => ({
  booking_id, status, start_at, end_at, service_name:'Grooming <script>', pet_name:'Hammy & friends',
  price:'25.10', payment_id:null, invoice_available:1, ...extra
});
const now = Date.parse('2037-02-01T10:00:00+08:00');

test('booking groups use appointment end times in Singapore time and keep terminal statuses in history', () => {
  const result = groupBookings([
    row(1,'confirmed','2037-02-02 10:00:00','2037-02-02 11:00:00'),
    row(2,'pending','2037-02-03 10:00:00','2037-02-03 11:00:00'),
    row(3,'confirmed','2037-02-01 09:00:00','2037-02-01 11:00:00'),
    row(4,'confirmed','2037-02-01 09:00:00','2037-02-01 10:00:00'),
    row(5,'completed','2037-02-04 10:00:00','2037-02-04 11:00:00'),
    row(6,'cancelled','2037-02-05 10:00:00','2037-02-05 11:00:00')
  ],now);
  assert.deepEqual(result.upcoming.map(booking=>booking.booking_id),[3,1,2]);
  assert.deepEqual(result.past.map(booking=>booking.booking_id),[6,5,4]);
  assert.equal(result.upcoming[0].inProgress,true);
  assert.ok(result.past.every(booking=>!booking.inProgress));
  const midnight = groupBookings([
    row(7,'confirmed','2037-01-31 23:00:00','2037-02-01 00:00:00'),
    row(8,'confirmed','2037-02-01 00:00:00','2037-02-01 01:00:00')
  ],Date.parse('2037-01-31T16:00:00Z'));
  assert.deepEqual(midnight.past.map(booking=>booking.booking_id),[7]);
  assert.equal(midnight.upcoming[0].inProgress,true);
});

test('customer filters reject unsupported values and malformed identifiers before querying',async()=>{
  for(const status of ['pending','paid','confirmed OR 1=1',['confirmed'],{}]) {
    await assert.rejects(model.customerBookings(2,status),/valid booking status/);
  }
  await assert.rejects(model.customerBookings('2 OR 1=1','confirmed'),/Invalid identifier/);
});

test('booking controller uses the session user and preserves the selected filter',async t=>{
  const query=t.mock.method(model,'customerBookings',async()=>[row(1,'confirmed','2037-02-02 10:00:00','2037-02-02 11:00:00')]);
  t.mock.method(Date,'now',()=>now);
  const res={headers:{},set(name,value){this.headers[name]=value;},render(view,data){this.view=view;this.data=data;}};
  await index({session:{user:{id:2}},query:{status:'confirmed',user_id:'3'}},res);
  assert.deepEqual(query.mock.calls[0].arguments,[2,'confirmed']);
  assert.equal(res.view,'bookings');
  assert.equal(res.data.selectedStatus,'confirmed');
  assert.equal(res.headers['Cache-Control'],'no-store');
  assert.equal(res.data.upcoming.length,1);
});

test('My Bookings renders escaped details, status filters, empty states, and payment-aware invoice links',async()=>{
  const filename=path.join(__dirname,'../views/bookings.ejs');
  const data={session:{user:{id:2,role:'user',name:'Amy'}},notice:[],selectedStatus:'',...groupBookings([
    row(1,'confirmed','2037-02-02 10:00:00','2037-02-02 11:00:00'),
    row(2,'pending','2037-02-03 10:00:00','2037-02-03 11:00:00',{payment_id:42,invoice_available:0})
  ],now)};
  const html=await ejs.renderFile(filename,data);
  assert.ok(html.includes('href="/bookings"'));
  assert.ok(html.includes('Grooming &lt;script&gt;'));
  assert.ok(!html.includes('Grooming <script>'));
  assert.ok(html.includes('Hammy &amp; friends'));
  assert.ok(html.includes('2037-02-02'));
  assert.ok(html.includes('10:00 &ndash; 11:00'));
  assert.ok(html.includes('$25.10'));
  assert.ok(html.includes('href="/invoices/1"'));
  assert.ok(!html.includes('href="/invoices/2"'));
  assert.ok(html.includes('href="/payments/42"'));
  const empty=await ejs.renderFile(filename,{...data,selectedStatus:'cancelled',upcoming:[],past:[]});
  assert.match(empty,/<option value="cancelled" selected>/);
  assert.match(empty,/No upcoming bookings match/);
  assert.match(empty,/No past bookings match/);
  const nav=path.join(__dirname,'../views/partials/navbar.ejs');
  for(const session of [{},{user:{role:'admin',name:'Admin'}}]) {
    assert.ok(!(await ejs.renderFile(nav,{session})).includes('href="/bookings"'));
  }
});

after(async()=>{await require('../config/db').promise().end();});

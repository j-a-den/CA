// Pet Care Journal System
require('dotenv').config({ path: require('path').join(__dirname, '.env'), quiet: true });
const express = require('express');
const session = require('express-session');
const flash = require('connect-flash');
require('./config/db');

const authRoutes = require('./routes/authRoutes');
const pageRoutes = require('./routes/pageRoutes');
const adminRoutes = require('./routes/adminRoutes');
const petRoutes = require('./routes/petRoutes');
const journalRoutes = require('./routes/journalRoutes');

const app = express();
const PORT = 3000;


// View Engine and Middleware
app.set('view engine', 'ejs');
app.set('views', require('path').join(__dirname, 'views'));
app.set('trust proxy', 'loopback');
app.post(['/webhooks/stripe','/payments/webhook'], express.raw({ type: 'application/json', limit: '256kb' }), require('./controllers/stripeWebhookController').receive);
app.use(express.urlencoded({ extended: true }));
app.use(express.static(require('path').join(__dirname, 'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || 'petcare-local-development-only',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto' }
}));
app.use(flash());
app.use(require('./middleware/serviceSecurity'));
app.use(require('./routes/serviceRoutes'));
app.use(require('./routes/paymentRoutes'));

app.use(authRoutes);
app.use(pageRoutes);
app.use(adminRoutes);
app.use(petRoutes);
app.use(journalRoutes);

if (require.main === module) app.listen(PORT, () => {
  console.log(`App running on http://localhost:${PORT}`);
  require('./services/paymentService').startReconciliation();
});
module.exports = app;

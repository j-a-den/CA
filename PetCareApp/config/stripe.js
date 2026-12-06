const Stripe = require('stripe');
let client;

function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY || '';
  if (!key.startsWith('sk_test_')) throw new Error('Stripe test payments are not configured. Please contact the administrator.');
  if (!process.env.STRIPE_WEBHOOK_SECRET?.startsWith('whsec_')) throw new Error('The Stripe test webhook is not configured. Please contact the administrator.');
  if (!client) client = new Stripe(key, { apiVersion:'2026-11-18.endive', maxNetworkRetries: 2, timeout: 15000 });
  return client;
}

function baseUrl() {
  const value = process.env.APP_BASE_URL || 'http://localhost:3000';
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('APP_BASE_URL must be the application origin.');
  if (url.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(url.hostname)) throw new Error('Use an HTTPS application URL for ngrok.');
  return url.origin;
}

module.exports = { getStripe, baseUrl };

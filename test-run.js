'use strict';

const mongoose = require('mongoose');

require('./models/userCreatorCustomer');
require('./models/product');
require('./models/auditLog');
require('./models/orderAndCoupon.saas');

const MONGO_URI = process.env.MONGO_URI;

async function main() {
  if (!MONGO_URI) {
    console.log('Models loaded successfully:', Object.keys(mongoose.models));
    console.log('Add MONGO_URI to connect to MongoDB Atlas.');
    return;
  }

  try {
    await mongoose.connect(MONGO_URI);
    console.log('MongoDB connected successfully!');
    console.log('Registered models:', Object.keys(mongoose.models));
  } catch (err) {
    console.error('Connection error:', err.message);
  } finally {
    await mongoose.disconnect();
  }
}

main();

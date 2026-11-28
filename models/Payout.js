const mongoose = require('mongoose');
const PayoutSchema = new mongoose.Schema({
  creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator' },
  amount: Number,
  method: String,
  accountTitle: String,
  accountNumber: String,
  bankName: String,
  payoutReference: String,
  status: { type: String, default: 'PENDING' }
}, { timestamps: true });
module.exports = mongoose.model('Payout', PayoutSchema);

const express = require('express');
require('./models/userCreatorCustomer');
require('./models/product');
require('./models/orderAndCoupon.saas');
require('./models/auditLog');

const app = express();
app.use(express.json());

app.get('/', (req, res) => {
  res.send('Creator Marketplace Server Chal Raha Hai!');
});

app.get('/health', (req, res) => {
  res.json({ status: 'OK', message: 'Models loaded, DB baad me jorein ge' });
});


let products = [];
app.get('/api/products', (req, res) => { res.json(products); });
app.post('/api/products', (req, res) => {
  const { title, price, creator } = req.body;
  if (!title || !price) return res.status(400).json({ error: 'title aur price zaroori hai' });
  const p = { id: Date.now(), title, price, creator: creator || 'Irfan', createdAt: new Date() };
  products.push(p);
  res.status(201).json(p);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server chal gaya PORT ' + PORT + ' par'));

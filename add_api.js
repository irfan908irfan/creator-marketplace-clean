const fs = require('fs');
let code = fs.readFileSync('server.js', 'utf8');
let add = `
let products = [];
app.get('/api/products', (req, res) => { res.json(products); });
app.post('/api/products', (req, res) => {
  const { title, price, creator } = req.body;
  if (!title || !price) return res.status(400).json({ error: 'title aur price zaroori hai' });
  const p = { id: Date.now(), title, price, creator: creator || 'Irfan', createdAt: new Date() };
  products.push(p);
  res.status(201).json(p);
});
`;
code = code.replace("const PORT", add + "\nconst PORT");
fs.writeFileSync('server.js', code);
console.log('Ho gaya! API add ho gayi');

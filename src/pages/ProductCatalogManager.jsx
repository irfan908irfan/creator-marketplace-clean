import React, { useMemo, useState } from 'react';
import {
  ALLOWED_CURRENCIES,
  MAX_IMAGES,
  MAX_VARIANTS,
  MAX_WEIGHT_GRAMS,
  MAX_LOW_STOCK_THRESHOLD,
  SKU_REGEX,
  parseMajorCurrencyToMinor,
  formatMinorAmount,
  calculateDiscountPercent,
  normalizeSlug,
  normalizeSku,
  normalizeTagsArray,
  normalizeImagesAndPrimary,
  isValidHttpOrHttpsUrl,
  buildSeo,
  normalizeAndValidateVariants,
  buildOrderLineItemFromProduct
} from '../utils/productCatalogUtils';

const INITIAL_FORM = {
  tenantId: 'tenant-a',
  creatorId: 'creator_01',
  name: 'Embroidered Lawn Suit',
  slug: '',
  sku: 'LWN-001',
  category: 'Apparel',
  subcategory: 'Unstitched',
  brand: 'Noor Threads',
  currency: 'PKR',
  priceMajor: '4000',
  compareAtMajor: '4800',
  stock: 15,
  lowStockThreshold: 3,
  weight: 650,
  description: 'Hand-embroidered lawn suit with chiffon dupatta.',
  tagsText: 'lawn, embroidered, summer, eid',
  imageUrl: '',
  isActive: true
};

const INITIAL_VARIANTS = [
  {
    _id: 'var_1',
    size: 'M',
    color: 'Emerald',
    material: 'Lawn',
    style: '3-Piece',
    additionalPrice: 0,
    stock: 8,
    lowStockThreshold: 3,
    sku: 'LWN-001-M-EMR'
  }
];

export default function ProductCatalogManager({ onAddLineItem }) {
  const [form, setForm] = useState(INITIAL_FORM);
  const [galleryUrls, setGalleryUrls] = useState([]);
  const [draftGalleryUrl, setDraftGalleryUrl] = useState('');
  const [variants, setVariants] = useState(INITIAL_VARIANTS);

  const [draftVariant, setDraftVariant] = useState({
    size: 'L',
    color: 'Maroon',
    material: 'Lawn',
    style: '3-Piece',
    additionalPriceMajor: '250',
    stock: 6,
    lowStockThreshold: 2,
    sku: 'LWN-001-L-MRN'
  });

  const [selectedVariantId, setSelectedVariantId] = useState('var_1');
  const [lineItemQty, setLineItemQty] = useState(1);
  const [lastLineItem, setLastLineItem] = useState(null);
  const [message, setMessage] = useState(null);

  const basePriceMinor = useMemo(
    () => parseMajorCurrencyToMinor(form.priceMajor),
    [form.priceMajor]
  );

  const compareAtMinor = useMemo(
    () => parseMajorCurrencyToMinor(form.compareAtMajor),
    [form.compareAtMajor]
  );

  const discountPercent = useMemo(
    () => calculateDiscountPercent(basePriceMinor, compareAtMinor),
    [basePriceMinor, compareAtMinor]
  );

  const computedSlug = useMemo(
    () => normalizeSlug(form.slug, form.name),
    [form.slug, form.name]
  );

  const computedSeo = useMemo(
    () =>
      buildSeo({}, form.name, form.description, [
        form.name,
        form.brand,
        form.category
      ]),
    [form.name, form.description, form.brand, form.category]
  );

  const variantCheck = useMemo(
    () =>
      normalizeAndValidateVariants(
        variants,
        basePriceMinor > 0 ? basePriceMinor : 1
      ),
    [variants, basePriceMinor]
  );

  const tagsCheck = useMemo(
    () => normalizeTagsArray(form.tagsText),
    [form.tagsText]
  );

  const effectiveStock =
    variants.length > 0 ? variantCheck.totalStock : Number(form.stock || 0);

  const handleResetDraft = () => {
    setForm(INITIAL_FORM);
    setGalleryUrls([]);
    setDraftGalleryUrl('');
    setVariants(INITIAL_VARIANTS);
    setSelectedVariantId('var_1');
    setLineItemQty(1);
    setLastLineItem(null);
    setMessage({ type: 'info', text: 'Product draft reset to defaults.' });
  };

  const handleAddGalleryUrl = () => {
    const cleanUrl = draftGalleryUrl.trim();
    if (!cleanUrl) return;
    if (!isValidHttpOrHttpsUrl(cleanUrl, true)) {
      setMessage({
        type: 'error',
        text: 'Gallery image must be a valid http/https URL.'
      });
      return;
    }
    if (galleryUrls.length >= MAX_IMAGES) {
      setMessage({
        type: 'error',
        text: `Maximum ${MAX_IMAGES} gallery images allowed.`
      });
      return;
    }
    if (galleryUrls.includes(cleanUrl)) {
      setMessage({ type: 'error', text: 'Duplicate image URL in gallery.' });
      return;
    }
    setGalleryUrls((prev) => [...prev, cleanUrl]);
    setDraftGalleryUrl('');
    setMessage(null);
  };

  const handleRemoveGalleryUrl = (urlToRemove) => {
    setGalleryUrls((prev) => prev.filter((u) => u !== urlToRemove));
  };

  const handleAddVariant = () => {
    if (variants.length >= MAX_VARIANTS) {
      setMessage({
        type: 'error',
        text: `Maximum ${MAX_VARIANTS} variants allowed.`
      });
      return;
    }

    const addMinor = parseMajorCurrencyToMinor(
      draftVariant.additionalPriceMajor
    );
    if (addMinor < 0) {
      setMessage({
        type: 'error',
        text: 'Enter a valid non-negative additional price.'
      });
      return;
    }

    const candidate = {
      _id: `var_${Date.now()}`,
      size: draftVariant.size,
      color: draftVariant.color,
      material: draftVariant.material,
      style: draftVariant.style,
      additionalPrice: addMinor,
      stock: Number(draftVariant.stock || 0),
      lowStockThreshold: Number(draftVariant.lowStockThreshold || 3),
      sku: normalizeSku(draftVariant.sku)
    };

    const nextList = [...variants, candidate];
    const check = normalizeAndValidateVariants(
      nextList,
      basePriceMinor > 0 ? basePriceMinor : 1
    );
    if (!check.valid) {
      setMessage({ type: 'error', text: check.error });
      return;
    }

    if (normalizeSku(form.sku) === candidate.sku) {
      setMessage({
        type: 'error',
        text: 'Variant SKU cannot match main Product SKU.'
      });
      return;
    }

    setVariants(check.variants);
    setSelectedVariantId(candidate._id);
    setMessage({ type: 'success', text: `Variant ${candidate.sku} added.` });
  };

  const handleAdjustVariantStock = (id, delta) => {
    setVariants((prev) =>
      prev.map((v) =>
        v._id === id ? { ...v, stock: Math.max(0, (v.stock || 0) + delta) } : v
      )
    );
  };

  const handleRemoveVariant = (id) => {
    setVariants((prev) => {
      const remaining = prev.filter((v) => v._id !== id);
      if (String(selectedVariantId) === String(id)) {
        setSelectedVariantId(remaining[0]?._id || '');
      }
      return remaining;
    });
  };

  const handleSaveProduct = (e) => {
    e.preventDefault();
    const cleanSku = normalizeSku(form.sku);
    if (!cleanSku || !SKU_REGEX.test(cleanSku)) {
      setMessage({ type: 'error', text: 'Invalid main Product SKU format.' });
      return;
    }
    if (basePriceMinor < 1) {
      setMessage({
        type: 'error',
        text: 'Selling price must be greater than 0.'
      });
      return;
    }
    if (compareAtMinor < 0) {
      setMessage({ type: 'error', text: 'Invalid compare-at price.' });
      return;
    }
    if (compareAtMinor > 0 && compareAtMinor < basePriceMinor) {
      setMessage({
        type: 'error',
        text: 'Compare-at price cannot be less than selling price.'
      });
      return;
    }
    const weightNum = Number(form.weight || 0);
    if (!Number.isFinite(weightNum) || weightNum < 0 || weightNum > MAX_WEIGHT_GRAMS) {
      setMessage({
        type: 'error',
        text: `Weight must be between 0 and ${MAX_WEIGHT_GRAMS}g.`
      });
      return;
    }
    const lowStockNum = Number(form.lowStockThreshold || 0);
    if (
      !Number.isFinite(lowStockNum) ||
      lowStockNum < 0 ||
      lowStockNum > MAX_LOW_STOCK_THRESHOLD
    ) {
      setMessage({
        type: 'error',
        text: `Low-stock threshold must be between 0 and ${MAX_LOW_STOCK_THRESHOLD}.`
      });
      return;
    }
    if (
      form.imageUrl.trim() &&
      !isValidHttpOrHttpsUrl(form.imageUrl.trim(), true)
    ) {
      setMessage({
        type: 'error',
        text: 'Primary image URL must be a valid http/https URL.'
      });
      return;
    }
    if (variants.length > 0 && !variantCheck.valid) {
      setMessage({ type: 'error', text: variantCheck.error });
      return;
    }
    if (!tagsCheck.valid) {
      setMessage({ type: 'error', text: tagsCheck.error });
      return;
    }

    const media = normalizeImagesAndPrimary(galleryUrls, form.imageUrl);
    if (!media.valid) {
      setMessage({ type: 'error', text: media.error });
      return;
    }

    const payload = {
      _id: 'prod_preview_01',
      tenantId: form.tenantId,
      creatorId: form.creatorId,
      name: form.name.trim(),
      slug: computedSlug,
      sku: cleanSku,
      category: form.category.trim(),
      subcategory: form.subcategory.trim(),
      brand: form.brand.trim(),
      currency: form.currency,
      price: basePriceMinor,
      compareAtPrice: compareAtMinor,
      stock: effectiveStock,
      lowStockThreshold: lowStockNum,
      weight: weightNum,
      description: form.description.trim(),
      tags: tagsCheck.tags,
      seo: computedSeo,
      images: media.images,
      imageUrl: media.imageUrl,
      variants: variants.length > 0 ? variantCheck.variants : [],
      isActive: form.isActive
    };

    try {
      const qty = parseInt(lineItemQty, 10);
      const lineItem = buildOrderLineItemFromProduct(payload, {
        variantId: variants.length > 0 ? selectedVariantId : null,
        quantity: Number.isFinite(qty) ? qty : 1
      });
      setLastLineItem(lineItem);
      if (onAddLineItem) onAddLineItem(lineItem);
      setMessage({
        type: 'success',
        text: `Validated "${payload.name}" (${formatMinorAmount(
          lineItem.priceAtPurchase,
          payload.currency
        )} × ${lineItem.quantity}).`
      });
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    }
  };

  return (
    <div style={styles.wrap}>
      <div style={styles.top}>
        <div>
          <h2 style={{ margin: 0 }}>
            Product Catalog, Variants & Line-Item Builder
          </h2>
          <small style={{ color: '#64748b' }}>
            SKU Uniqueness • Minor-Unit Pricing • Auto Variant Stock Sync • SEO
            Generator
          </small>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          {discountPercent > 0 && (
            <span style={styles.discountBadge}>{discountPercent}% OFF</span>
          )}
          <button
            type="button"
            style={styles.resetBtn}
            onClick={handleResetDraft}
          >
            Reset Draft
          </button>
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '13px',
              fontWeight: 600
            }}
          >
            <input
              type="checkbox"
              checked={form.isActive}
              onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
            />
            Active Product
          </label>
        </div>
      </div>

      {message && (
        <div
          style={{
            ...styles.alert,
            background:
              message.type === 'error'
                ? '#fee2e2'
                : message.type === 'info'
                  ? '#e0f2fe'
                  : '#dcfce7',
            color:
              message.type === 'error'
                ? '#991b1b'
                : message.type === 'info'
                  ? '#075985'
                  : '#166534'
          }}
        >
          {message.text}
        </div>
      )}

      <form onSubmit={handleSaveProduct} style={styles.grid}>
        <div style={styles.card}>
          <h3 style={styles.title}>Core Product Details</h3>
          <div style={styles.formGrid}>
            <div>
              <label style={styles.label}>Product Name</label>
              <input
                style={styles.input}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
            <div>
              <label style={styles.label}>Slug (Auto-generated if blank)</label>
              <input
                style={styles.input}
                placeholder={computedSlug}
                value={form.slug}
                onChange={(e) => setForm({ ...form, slug: e.target.value })}
              />
            </div>
            <div>
              <label style={styles.label}>Main SKU</label>
              <input
                style={{ ...styles.input, textTransform: 'uppercase' }}
                value={form.sku}
                onChange={(e) => setForm({ ...form, sku: e.target.value })}
              />
            </div>
            <div>
              <label style={styles.label}>Currency</label>
              <select
                style={styles.input}
                value={form.currency}
                onChange={(e) => setForm({ ...form, currency: e.target.value })}
              >
                {ALLOWED_CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label style={styles.label}>Selling Price ({form.currency})</label>
              <input
                type="number"
                step="0.01"
                style={styles.input}
                value={form.priceMajor}
                onChange={(e) =>
                  setForm({ ...form, priceMajor: e.target.value })
                }
              />
            </div>
            <div>
              <label style={styles.label}>
                Compare-At Price ({form.currency})
              </label>
              <input
                type="number"
                step="0.01"
                style={styles.input}
                value={form.compareAtMajor}
                onChange={(e) =>
                  setForm({ ...form, compareAtMajor: e.target.value })
                }
              />
            </div>
            <div>
              <label style={styles.label}>Category</label>
              <input
                style={styles.input}
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
              />
            </div>
            <div>
              <label style={styles.label}>
                Total Stock (
                {variants.length > 0 ? 'Synced from Variants' : 'Direct'})
              </label>
              <input
                type="number"
                disabled={variants.length > 0}
                style={styles.input}
                value={effectiveStock}
                onChange={(e) =>
                  setForm({ ...form, stock: Number(e.target.value) })
                }
              />
            </div>
            <div>
              <label style={styles.label}>Weight (grams)</label>
              <input
                type="number"
                min="0"
                style={styles.input}
                value={form.weight}
                onChange={(e) =>
                  setForm({ ...form, weight: Number(e.target.value) })
                }
              />
            </div>
            <div>
              <label style={styles.label}>Low-Stock Alert Threshold</label>
              <input
                type="number"
                min="0"
                style={styles.input}
                value={form.lowStockThreshold}
                onChange={(e) =>
                  setForm({ ...form, lowStockThreshold: Number(e.target.value) })
                }
              />
            </div>
          </div>

          <div style={{ marginTop: '10px' }}>
            <label style={styles.label}>Primary Image URL (Optional)</label>
            <input
              style={styles.input}
              placeholder="https://example.com/product.jpg"
              value={form.imageUrl}
              onChange={(e) => setForm({ ...form, imageUrl: e.target.value })}
            />
          </div>

          <div style={{ marginTop: '10px' }}>
            <label style={styles.label}>
              Gallery Images ({galleryUrls.length}/{MAX_IMAGES})
            </label>
            <div style={{ display: 'flex', gap: '6px' }}>
              <input
                style={styles.input}
                placeholder="https://example.com/angle-2.jpg"
                value={draftGalleryUrl}
                onChange={(e) => setDraftGalleryUrl(e.target.value)}
              />
              <button
                type="button"
                style={styles.addBtn}
                onClick={handleAddGalleryUrl}
              >
                Add
              </button>
            </div>
            {galleryUrls.length > 0 && (
              <div style={{ marginTop: '6px', display: 'grid', gap: '4px' }}>
                {galleryUrls.map((url) => (
                  <div key={url} style={styles.galleryItem}>
                    <span style={styles.galleryUrlText}>{url}</span>
                    <button
                      type="button"
                      style={styles.delBtn}
                      onClick={() => handleRemoveGalleryUrl(url)}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div style={{ marginTop: '10px' }}>
            <label style={styles.label}>Tags (Comma-separated, max 20)</label>
            <input
              style={styles.input}
              value={form.tagsText}
              onChange={(e) => setForm({ ...form, tagsText: e.target.value })}
            />
          </div>

          <div style={styles.subBox}>
            <h4 style={{ margin: '0 0 8px' }}>
              Variants ({variants.length}/{MAX_VARIANTS})
            </h4>
            <div style={styles.variantRowInputs}>
              <input
                style={styles.input}
                placeholder="Size (L)"
                value={draftVariant.size}
                onChange={(e) =>
                  setDraftVariant({ ...draftVariant, size: e.target.value })
                }
              />
              <input
                style={styles.input}
                placeholder="Color (Maroon)"
                value={draftVariant.color}
                onChange={(e) =>
                  setDraftVariant({ ...draftVariant, color: e.target.value })
                }
              />
              <input
                style={styles.input}
                placeholder="+Price"
                type="number"
                step="0.01"
                value={draftVariant.additionalPriceMajor}
                onChange={(e) =>
                  setDraftVariant({
                    ...draftVariant,
                    additionalPriceMajor: e.target.value
                  })
                }
              />
              <input
                style={styles.input}
                placeholder="Stock"
                type="number"
                value={draftVariant.stock}
                onChange={(e) =>
                  setDraftVariant({ ...draftVariant, stock: e.target.value })
                }
              />
              <input
                style={{ ...styles.input, textTransform: 'uppercase' }}
                placeholder="Variant SKU"
                value={draftVariant.sku}
                onChange={(e) =>
                  setDraftVariant({ ...draftVariant, sku: e.target.value })
                }
              />
              <button
                type="button"
                style={styles.addBtn}
                onClick={handleAddVariant}
              >
                + Add
              </button>
            </div>

            {variants.map((v) => {
              const isLowStock = v.stock <= (v.lowStockThreshold ?? 3);
              const unitMinor =
                (basePriceMinor > 0 ? basePriceMinor : 0) +
                (v.additionalPrice || 0);
              return (
                <div key={v._id} style={styles.variantItem}>
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px'
                      }}
                    >
                      <b>{v.sku}</b>
                      <span>
                        — {[v.size, v.color, v.material, v.style]
                          .filter(Boolean)
                          .join(' / ')}
                      </span>
                      {isLowStock && (
                        <span style={styles.lowStockBadge}>Low Stock</span>
                      )}
                    </div>
                    <div style={{ fontSize: '12px', color: '#475569' }}>
                      Unit Price: {formatMinorAmount(unitMinor, form.currency)}{' '}
                      • Stock: {v.stock}
                    </div>
                  </div>
                  <div
                    style={{ display: 'flex', gap: '4px', alignItems: 'center' }}
                  >
                    <button
                      type="button"
                      style={styles.stepBtn}
                      onClick={() => handleAdjustVariantStock(v._id, -1)}
                    >
                      -1
                    </button>
                    <button
                      type="button"
                      style={styles.stepBtn}
                      onClick={() => handleAdjustVariantStock(v._id, 1)}
                    >
                      +1
                    </button>
                    <button
                      type="button"
                      style={styles.delBtn}
                      onClick={() => handleRemoveVariant(v._id)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div style={styles.card}>
          <h3 style={styles.title}>SEO & Order Line-Item Preview</h3>
          <div style={styles.seoBox}>
            <div style={{ fontSize: '12px', color: '#64748b' }}>
              Slug: <code>/{computedSlug || 'product-slug'}</code>
            </div>
            <div style={{ fontWeight: 700, color: '#1d4ed8', marginTop: '4px' }}>
              {computedSeo.title}
            </div>
            <div style={{ fontSize: '13px', color: '#334155', marginTop: '2px' }}>
              {computedSeo.description}
            </div>
          </div>

          <div style={{ marginTop: '12px' }}>
            <label style={styles.label}>
              Normalized Tags ({tagsCheck.tags.length})
            </label>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              {tagsCheck.tags.map((t) => (
                <span key={t} style={styles.tagChip}>
                  #{t}
                </span>
              ))}
            </div>
          </div>

          <div style={styles.subBox}>
            <h4 style={{ margin: '0 0 8px' }}>Checkout Line-Item Generator</h4>
            {variants.length > 0 && (
              <div style={{ marginBottom: '8px' }}>
                <label style={styles.label}>Select Variant</label>
                <select
                  style={styles.input}
                  value={selectedVariantId}
                  onChange={(e) => setSelectedVariantId(e.target.value)}
                >
                  {variants.map((v) => (
                    <option key={v._id} value={v._id}>
                      {v.sku} ({v.size || '-'} / {v.color || '-'}) — Stock:{' '}
                      {v.stock}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <label style={styles.label}>Quantity</label>
            <input
              type="number"
              min="1"
              style={styles.input}
              value={lineItemQty}
              onChange={(e) => setLineItemQty(e.target.value)}
            />
            <button type="submit" style={styles.primaryBtn}>
              Validate & Build Order Line Item
            </button>

            {lastLineItem && (
              <div style={styles.linePreview}>
                <div>
                  <strong>Generated Line Item:</strong>{' '}
                  <code>{lastLineItem.sku}</code>
                </div>
                <div>
                  Unit Price:{' '}
                  {formatMinorAmount(
                    lastLineItem.priceAtPurchase,
                    lastLineItem.currency
                  )}{' '}
                  × {lastLineItem.quantity}
                </div>
              </div>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}

const styles = {
  wrap: {
    fontFamily: 'system-ui, -apple-system, sans-serif',
    maxWidth: '1060px',
    margin: '0 auto',
    padding: '16px',
    color: '#0f172a'
  },
  top: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '12px',
    marginBottom: '14px'
  },
  discountBadge: {
    fontSize: '12px',
    fontWeight: 700,
    background: '#fef3c7',
    color: '#b45309',
    padding: '4px 10px',
    borderRadius: '999px'
  },
  lowStockBadge: {
    fontSize: '11px',
    fontWeight: 700,
    background: '#fee2e2',
    color: '#b91c1c',
    padding: '2px 7px',
    borderRadius: '999px'
  },
  resetBtn: {
    padding: '6px 10px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer'
  },
  alert: {
    padding: '10px 14px',
    borderRadius: '8px',
    marginBottom: '12px',
    fontSize: '13px',
    fontWeight: 600
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
    gap: '16px'
  },
  card: {
    background: '#fff',
    border: '1px solid #e2e8f0',
    borderRadius: '12px',
    padding: '16px'
  },
  title: { marginTop: 0, marginBottom: '12px', fontSize: '16px' },
  formGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: '10px'
  },
  input: {
    padding: '8px 10px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    fontSize: '13px',
    width: '100%',
    boxSizing: 'border-box'
  },
  label: {
    display: 'block',
    fontSize: '12px',
    fontWeight: 600,
    marginBottom: '4px',
    color: '#475569'
  },
  subBox: {
    marginTop: '14px',
    padding: '12px',
    borderRadius: '8px',
    background: '#f8fafc',
    border: '1px solid #e2e8f0'
  },
  galleryItem: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '8px',
    padding: '6px 8px',
    background: '#f8fafc',
    border: '1px solid #e2e8f0',
    borderRadius: '6px',
    fontSize: '12px'
  },
  galleryUrlText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: '#334155'
  },
  variantRowInputs: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(95px, 1fr))',
    gap: '6px',
    marginBottom: '10px'
  },
  variantItem: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 10px',
    background: '#fff',
    border: '1px solid #e2e8f0',
    borderRadius: '6px',
    marginBottom: '6px',
    fontSize: '13px'
  },
  stepBtn: {
    padding: '4px 7px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    background: '#f8fafc',
    fontSize: '11px',
    fontWeight: 600,
    cursor: 'pointer'
  },
  addBtn: {
    padding: '8px',
    borderRadius: '6px',
    border: 'none',
    background: '#0f172a',
    color: '#fff',
    fontWeight: 600,
    cursor: 'pointer'
  },
  delBtn: {
    padding: '4px 8px',
    borderRadius: '6px',
    border: '1px solid #fecaca',
    background: '#fff',
    color: '#b91c1c',
    fontSize: '12px',
    cursor: 'pointer'
  },
  seoBox: {
    padding: '10px',
    borderRadius: '8px',
    background: '#f8fafc',
    border: '1px solid #e2e8f0'
  },
  tagChip: {
    fontSize: '12px',
    background: '#eff6ff',
    color: '#1d4ed8',
    padding: '3px 8px',
    borderRadius: '999px'
  },
  primaryBtn: {
    marginTop: '10px',
    width: '100%',
    padding: '10px',
    borderRadius: '8px',
    border: 'none',
    background: '#16a34a',
    color: '#fff',
    fontWeight: 700,
    cursor: 'pointer'
  },
  linePreview: {
    marginTop: '10px',
    padding: '8px 10px',
    borderRadius: '6px',
    background: '#f0fdf4',
    border: '1px solid #bbf7d0',
    fontSize: '12px',
    color: '#166534'
  }
};

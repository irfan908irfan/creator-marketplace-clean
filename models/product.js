'use strict';

const mongoose = require('mongoose');
const net = require('net');

const ALLOWED_CURRENCIES = [
  'PKR',
  'INR',
  'USD',
  'EUR',
  'GBP',
  'AED',
  'SAR'
];

const MAX_IMAGES = 10;
const MAX_TAGS = 20;
const MAX_VARIANTS = 50;
const MAX_PRICE_MINOR_UNITS = 100_000_000_000;
const MAX_WEIGHT_GRAMS = 500_000;
const MAX_LOW_STOCK_THRESHOLD = 10_000;

const SKU_REGEX =
  /^(?!.*--)[A-Z0-9][A-Z0-9-]{0,48}[A-Z0-9]$/;

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// --------------------------------------------------
// 1. Common Helpers
// --------------------------------------------------

function isSafeInteger(value) {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value)
  );
}

function stripControlChars(value) {
  if (typeof value !== 'string') return '';

  return value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

function normalizeTenantId(value) {
  if (typeof value !== 'string') return 'default-tenant';

  const cleaned = stripControlChars(value)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64);

  return cleaned || 'default-tenant';
}

function slugifyTitle(value) {
  if (typeof value !== 'string') return '';

  return stripControlChars(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 140);
}

function normalizeSlug(rawSlug, fallbackName = '') {
  const fromSlug =
    typeof rawSlug === 'string' && stripControlChars(rawSlug)
      ? slugifyTitle(rawSlug)
      : '';

  if (fromSlug) {
    return fromSlug;
  }

  return slugifyTitle(fallbackName);
}

function normalizeSku(value) {
  if (typeof value !== 'string') return '';

  return stripControlChars(value).toUpperCase();
}

function sanitizeTag(value) {
  if (typeof value !== 'string') return '';

  return stripControlChars(value)
    .replace(/[^\p{L}\p{N}\s_+#%.-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 40);
}

function normalizeTagsArray(rawTags) {
  const cleaned = Array.isArray(rawTags)
    ? rawTags
        .map(sanitizeTag)
        .filter((tag) => /[\p{L}\p{N}]/u.test(tag))
    : [];

  const unique = [...new Set(cleaned)];

  if (unique.length > MAX_TAGS) {
    throw new Error(
      `Maximum ${MAX_TAGS} tags are allowed.`
    );
  }

  return unique;
}

function normalizeImagesAndPrimary(rawImages, rawImageUrl) {
  const cleanedImages = Array.isArray(rawImages)
    ? [
        ...new Set(
          rawImages.map(stripControlChars).filter(Boolean)
        )
      ]
    : [];

  let primaryImage = stripControlChars(rawImageUrl || '');

  if (primaryImage) {
    if (!cleanedImages.includes(primaryImage)) {
      if (cleanedImages.length >= MAX_IMAGES) {
        throw new Error(
          `Maximum ${MAX_IMAGES} images are allowed.`
        );
      }
      cleanedImages.unshift(primaryImage);
    }
  } else if (cleanedImages.length > 0) {
    primaryImage = cleanedImages[0];
  }

  if (cleanedImages.length > MAX_IMAGES) {
    throw new Error(
      `Maximum ${MAX_IMAGES} images are allowed.`
    );
  }

  return {
    images: cleanedImages,
    imageUrl: primaryImage
  };
}

function buildSeo(rawSeo, fallbackName, fallbackDesc, fallbackParts) {
  const seoObj = isPlainObject(rawSeo) ? rawSeo : {};
  let title = stripControlChars(seoObj.title || '');
  let description = stripControlChars(seoObj.description || '');

  if (!title && fallbackName) {
    title = stripControlChars(fallbackName).slice(0, 70);
  }

  if (!description) {
    const baseText =
      fallbackDesc ||
      (Array.isArray(fallbackParts)
        ? fallbackParts.filter(Boolean).join(' - ')
        : '');
    description = stripControlChars(baseText).slice(0, 160);
  }

  return {
    title: title.slice(0, 70),
    description: description.slice(0, 160)
  };
}

function isPrivateIPv4(hostname) {
  const parts = hostname.split('.').map(Number);

  if (
    parts.length !== 4 ||
    parts.some(
      (part) =>
        !Number.isInteger(part) ||
        part < 0 ||
        part > 255
    )
  ) {
    return false;
  }

  const [a, b] = parts;

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isBlockedHostname(hostname) {
  if (!hostname || typeof hostname !== 'string') {
    return true;
  }

  const host = stripControlChars(hostname)
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');

  if (
    !host ||
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return true;
  }

  const ipType = net.isIP(host);

  if (ipType === 4 && isPrivateIPv4(host)) {
    return true;
  }

  if (ipType === 6) {
    if (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      /^fe[89ab]/.test(host) ||
      host.startsWith('::ffff:')
    ) {
      return true;
    }
  }

  return false;
}

function isHttpAllowed() {
  return (
    process.env.NODE_ENV === 'development' ||
    process.env.ALLOW_HTTP_IMAGE_URLS === 'true'
  );
}

function validImageUrl(value) {
  if (value === undefined || value === null || value === '') {
    return true;
  }

  if (typeof value !== 'string') {
    return false;
  }

  const cleaned = stripControlChars(value);

  if (!cleaned) {
    return true;
  }

  if (
    cleaned.length > 2048 ||
    /[\s"'<>`^|{}\\]/.test(cleaned)
  ) {
    return false;
  }

  try {
    const parsed = new URL(cleaned);

    const allowedProtocols = isHttpAllowed()
      ? ['https:', 'http:']
      : ['https:'];

    if (!allowedProtocols.includes(parsed.protocol)) {
      return false;
    }

    if (parsed.username || parsed.password) {
      return false;
    }

    if (isBlockedHostname(parsed.hostname)) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  );
}

function getUpdatePaths(update) {
  if (!isPlainObject(update)) return [];

  const paths = [];

  for (const [key, value] of Object.entries(update)) {
    if (key.startsWith('$')) {
      if (isPlainObject(value)) {
        paths.push(...Object.keys(value));
      }
    } else {
      paths.push(key);
    }
  }

  return paths;
}

function updateContainsPath(update, fieldName) {
  return getUpdatePaths(update).some(
    (path) =>
      path === fieldName ||
      path.startsWith(`${fieldName}.`)
  );
}

function getUpdatedValue(update, fieldName, fallback) {
  let current = fallback;

  if (Object.prototype.hasOwnProperty.call(update, fieldName)) {
    current = update[fieldName];
  } else if (
    update.$set &&
    Object.prototype.hasOwnProperty.call(update.$set, fieldName)
  ) {
    current = update.$set[fieldName];
  }

  if (
    update.$inc &&
    Object.prototype.hasOwnProperty.call(update.$inc, fieldName) &&
    typeof update.$inc[fieldName] === 'number'
  ) {
    const baseNum = typeof current === 'number' ? current : 0;
    current = baseNum + update.$inc[fieldName];
  }

  return current;
}

function extractFullVariantsReplacement(update) {
  if (Array.isArray(update.variants)) {
    return update.variants;
  }

  if (
    update.$set &&
    Array.isArray(update.$set.variants)
  ) {
    return update.$set.variants;
  }

  return null;
}

function setUpdateValue(update, field, value) {
  if (update.$set && isPlainObject(update.$set)) {
    update.$set[field] = value;
  } else {
    update[field] = value;
  }
}

function removeImmutableUpdateFields(update) {
  delete update.createdAt;

  if (update.$set) {
    delete update.$set.createdAt;
  }

  if (update.$setOnInsert) {
    delete update.$setOnInsert.createdAt;
  }
}

// --------------------------------------------------
// 2. Variant Normalization & Validation
// --------------------------------------------------

function normalizeAndValidateVariants(variants, basePrice) {
  if (!Array.isArray(variants)) {
    throw new Error('Variants must be an array.');
  }

  if (variants.length > MAX_VARIANTS) {
    throw new Error(
      `Maximum ${MAX_VARIANTS} variants are allowed.`
    );
  }

  if (
    typeof basePrice !== 'number' ||
    !Number.isSafeInteger(basePrice) ||
    basePrice < 1
  ) {
    throw new Error('Invalid base product price.');
  }

  const seenSkus = new Set();
  const seenCombinations = new Set();

  let totalStock = 0;

  const normalizedVariants = variants.map((rawVariant) => {
    if (!isPlainObject(rawVariant)) {
      throw new Error('Invalid variant data.');
    }

    const size = stripControlChars(rawVariant.size || '');
    const color = stripControlChars(rawVariant.color || '');
    const material = stripControlChars(rawVariant.material || '');
    const style = stripControlChars(rawVariant.style || '');

    const sku = normalizeSku(rawVariant.sku || '');

    const stock =
      rawVariant.stock === undefined
        ? 0
        : rawVariant.stock;

    const additionalPrice =
      rawVariant.additionalPrice === undefined
        ? 0
        : rawVariant.additionalPrice;

    const lowStockThreshold =
      rawVariant.lowStockThreshold === undefined
        ? 3
        : rawVariant.lowStockThreshold;

    if (!size && !color && !material && !style) {
      throw new Error(
        'Each variant must have at least one attribute.'
      );
    }

    if (
      typeof additionalPrice !== 'number' ||
      !Number.isSafeInteger(additionalPrice) ||
      additionalPrice < 0 ||
      additionalPrice > MAX_PRICE_MINOR_UNITS
    ) {
      throw new Error(
        'Variant additional price must be a non-negative safe integer.'
      );
    }

    const combinedPrice = basePrice + additionalPrice;

    if (
      !Number.isSafeInteger(combinedPrice) ||
      combinedPrice > MAX_PRICE_MINOR_UNITS
    ) {
      throw new Error(
        'Variant combined price exceeds the allowed maximum.'
      );
    }

    if (!isSafeInteger(stock) || stock < 0) {
      throw new Error(
        'Variant stock must be a non-negative safe integer.'
      );
    }

    if (
      !isSafeInteger(lowStockThreshold) ||
      lowStockThreshold < 0 ||
      lowStockThreshold > MAX_LOW_STOCK_THRESHOLD
    ) {
      throw new Error('Invalid variant low-stock threshold.');
    }

    if (!sku || sku.length < 2 || !SKU_REGEX.test(sku)) {
      throw new Error('Invalid variant SKU format.');
    }

    const combinationKey = [
      size.toLowerCase(),
      color.toLowerCase(),
      material.toLowerCase(),
      style.toLowerCase()
    ].join('::');

    if (seenCombinations.has(combinationKey)) {
      throw new Error(
        'Duplicate variant combination is not allowed.'
      );
    }

    if (seenSkus.has(sku)) {
      throw new Error(
        'Duplicate variant SKU in the same product.'
      );
    }

    seenCombinations.add(combinationKey);
    seenSkus.add(sku);

    totalStock += stock;

    if (!Number.isSafeInteger(totalStock)) {
      throw new Error(
        'Total variant stock exceeds safe integer limit.'
      );
    }

    const normalized = {
      size,
      color,
      material,
      style,
      additionalPrice,
      stock,
      lowStockThreshold,
      sku
    };

    if (rawVariant._id) {
      normalized._id = rawVariant._id;
    }

    return normalized;
  });

  return {
    normalizedVariants,
    variantSkus: [...seenSkus],
    totalStock
  };
}

// --------------------------------------------------
// 3. Variant Schema
// --------------------------------------------------

const variantSchema = new mongoose.Schema(
  {
    size: {
      type: String,
      trim: true,
      maxlength: 30,
      default: ''
    },

    color: {
      type: String,
      trim: true,
      maxlength: 30,
      default: ''
    },

    material: {
      type: String,
      trim: true,
      maxlength: 40,
      default: ''
    },

    style: {
      type: String,
      trim: true,
      maxlength: 40,
      default: ''
    },

    additionalPrice: {
      type: Number,
      default: 0,
      min: 0,
      max: MAX_PRICE_MINOR_UNITS,
      validate: {
        validator: isSafeInteger,
        message: 'Additional price must be a safe integer.'
      }
    },

    stock: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeInteger,
        message: 'Variant stock must be a safe integer.'
      }
    },

    lowStockThreshold: {
      type: Number,
      default: 3,
      min: 0,
      max: MAX_LOW_STOCK_THRESHOLD,
      validate: {
        validator: isSafeInteger,
        message: 'Invalid variant low-stock threshold.'
      }
    },

    sku: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 2,
      maxlength: 50,
      set: normalizeSku,
      match: [SKU_REGEX, 'Invalid variant SKU format.']
    }
  },
  {
    timestamps: false,
    strict: 'throw'
  }
);

// --------------------------------------------------
// 4. Main Product Schema
// --------------------------------------------------

const productSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      immutable: true,
      trim: true,
      minlength: 1,
      maxlength: 64,
      default: 'default-tenant',
      set: normalizeTenantId,
      index: true
    },

    creatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Creator',
      required: true,
      immutable: true,
      index: true
    },

    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120
    },

    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 2,
      maxlength: 140,
      match: [SLUG_REGEX, 'Invalid product slug format.']
    },

    sku: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 2,
      maxlength: 50,
      set: normalizeSku,
      match: [SKU_REGEX, 'Invalid product SKU format.']
    },

    skuRegistry: {
      type: [String],
      default: [],
      select: false
    },

    images: {
      type: [
        {
          type: String,
          trim: true,
          maxlength: 2048,
          set: stripControlChars,
          validate: {
            validator: validImageUrl,
            message: 'Invalid or unsafe image URL.'
          }
        }
      ],
      default: []
    },

    imageUrl: {
      type: String,
      trim: true,
      default: '',
      maxlength: 2048,
      set: stripControlChars,
      validate: {
        validator: validImageUrl,
        message: 'Invalid or unsafe primary image URL.'
      }
    },

    category: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 80,
      index: true
    },

    subcategory: {
      type: String,
      trim: true,
      maxlength: 80,
      default: ''
    },

    description: {
      type: String,
      trim: true,
      maxlength: 3000,
      default: ''
    },

    variants: {
      type: [variantSchema],
      default: []
    },

    weight: {
      type: Number,
      default: 0,
      min: 0,
      max: MAX_WEIGHT_GRAMS,
      validate: {
        validator: isSafeInteger,
        message: 'Weight must be a safe integer in grams.'
      }
    },

    brand: {
      type: String,
      trim: true,
      maxlength: 80,
      default: ''
    },

    tags: {
      type: [
        {
          type: String,
          trim: true,
          lowercase: true,
          maxlength: 40,
          set: sanitizeTag
        }
      ],
      default: []
    },

    seo: {
      title: {
        type: String,
        trim: true,
        maxlength: 70,
        default: ''
      },

      description: {
        type: String,
        trim: true,
        maxlength: 160,
        default: ''
      }
    },

    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      enum: ALLOWED_CURRENCIES,
      default: 'PKR'
    },

    price: {
      type: Number,
      required: true,
      min: 1,
      max: MAX_PRICE_MINOR_UNITS,
      validate: {
        validator: isSafeInteger,
        message: 'Price must be a positive safe integer.'
      }
    },

    compareAtPrice: {
      type: Number,
      default: 0,
      min: 0,
      max: MAX_PRICE_MINOR_UNITS,
      validate: {
        validator: isSafeInteger,
        message: 'Compare-at price must be a safe integer.'
      }
    },

    stock: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeInteger,
        message: 'Stock must be a safe integer.'
      }
    },

    lowStockThreshold: {
      type: Number,
      default: 3,
      min: 0,
      max: MAX_LOW_STOCK_THRESHOLD,
      validate: {
        validator: isSafeInteger,
        message: 'Low-stock threshold must be a safe integer.'
      }
    },

    ratingsAverage: {
      type: Number,
      default: 0,
      min: 0,
      max: 5,
      validate: {
        validator: (value) =>
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value >= 0 &&
          value <= 5,
        message: 'Average rating must be between 0 and 5.'
      }
    },

    ratingsQuantity: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: isSafeInteger,
        message: 'Ratings quantity must be a safe integer.'
      }
    },

    isActive: {
      type: Boolean,
      default: true,
      index: true
    },

    isDeleted: {
      type: Boolean,
      default: false,
      index: true
    },

    deletedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true,
    strict: 'throw',

    toJSON: {
      virtuals: true,
      transform: (doc, result) => {
        delete result.__v;
        delete result.isDeleted;
        delete result.deletedAt;
        delete result.skuRegistry;
        return result;
      }
    },

    toObject: {
      virtuals: true,
      transform: (doc, result) => {
        delete result.__v;
        delete result.isDeleted;
        delete result.deletedAt;
        delete result.skuRegistry;
        return result;
      }
    }
  }
);

// --------------------------------------------------
// 5. Checkout / Order Line-Item Helper
// --------------------------------------------------

productSchema.methods.toOrderLineItem = function ({
  variantId = null,
  quantity = 1
} = {}) {
  if (!isSafeInteger(quantity) || quantity < 1) {
    throw new Error('Quantity must be a positive safe integer.');
  }

  if (this.isDeleted || !this.isActive) {
    throw new Error('Product is not available for purchase.');
  }

  const hasVariants = Array.isArray(this.variants) && this.variants.length > 0;

  if (hasVariants) {
    if (!variantId) {
      throw new Error('Variant selection is required for this product.');
    }

    const matchedVariant = this.variants.id
      ? this.variants.id(variantId)
      : this.variants.find(
          (v) => String(v._id) === String(variantId)
        );

    if (!matchedVariant) {
      throw new Error('Selected variant does not exist on this product.');
    }

    if (matchedVariant.stock < quantity) {
      throw new Error('Insufficient stock for selected variant.');
    }

    const unitPrice = this.price + (matchedVariant.additionalPrice || 0);
    if (!isSafeInteger(unitPrice) || unitPrice < 1 || unitPrice > MAX_PRICE_MINOR_UNITS) {
      throw new Error('Invalid variant unit price.');
    }

    return {
      tenantId: this.tenantId,
      creatorId: this.creatorId,
      productId: this._id,
      variantId: matchedVariant._id,
      sku: matchedVariant.sku,
      name: this.name,
      imageUrl: this.imageUrl,
      currency: this.currency,
      priceAtPurchase: unitPrice,
      quantity
    };
  }

  if (variantId) {
    throw new Error('This product does not have variants.');
  }

  if (this.stock < quantity) {
    throw new Error('Insufficient product stock.');
  }

  return {
    tenantId: this.tenantId,
    creatorId: this.creatorId,
    productId: this._id,
    variantId: null,
    sku: this.sku,
    name: this.name,
    imageUrl: this.imageUrl,
    currency: this.currency,
    priceAtPurchase: this.price,
    quantity
  };
};

// --------------------------------------------------
// 6. Document Validation & Normalization
// --------------------------------------------------

productSchema.pre('validate', async function () {
  this.tenantId = normalizeTenantId(this.tenantId);
  if (!this.tenantId) {
    throw new Error('Invalid tenantId.');
  }

  this.name = stripControlChars(this.name || '');
  this.slug = normalizeSlug(this.slug, this.name);
  this.category = stripControlChars(this.category || '');
  this.subcategory = stripControlChars(this.subcategory || '');
  this.description = stripControlChars(this.description || '');
  this.brand = stripControlChars(this.brand || '');
  this.sku = normalizeSku(this.sku || '');

  this.seo = buildSeo(
    this.seo,
    this.name,
    this.description,
    [this.name, this.brand, this.category]
  );

  this.tags = normalizeTagsArray(this.tags);

  const normalizedMedia = normalizeImagesAndPrimary(
    this.images,
    this.imageUrl
  );
  this.images = normalizedMedia.images;
  this.imageUrl = normalizedMedia.imageUrl;

  if (
    this.compareAtPrice > 0 &&
    this.compareAtPrice < this.price
  ) {
    throw new Error(
      'Compare-at price must be greater than or equal to selling price.'
    );
  }

  if (this.isDeleted) {
    this.isActive = false;
    if (!this.deletedAt) {
      this.deletedAt = new Date();
    }
  } else {
    this.deletedAt = null;
  }

  const {
    normalizedVariants,
    variantSkus,
    totalStock
  } = normalizeAndValidateVariants(
    this.variants || [],
    this.price
  );

  this.variants = normalizedVariants;

  if (variantSkus.includes(this.sku)) {
    throw new Error(
      'Product SKU cannot match one of its variant SKUs.'
    );
  }

  if (this.variants.length > 0) {
    this.stock = totalStock;
  }

  const allSkus = [
    this.sku,
    ...variantSkus
  ];

  this.skuRegistry = [...new Set(allSkus)];

  if (this.creatorId && this.skuRegistry.length > 0) {
    const conflictFilter = {
      tenantId: this.tenantId,
      creatorId: this.creatorId,
      skuRegistry: { $in: this.skuRegistry },
      ...(this._id ? { _id: { $ne: this._id } } : {})
    };

    const conflictQuery = this.constructor
      .findOne(conflictFilter)
      .setOptions({ includeDeleted: true })
      .select('_id')
      .lean();

    if (this.$session && this.$session()) {
      conflictQuery.session(this.$session());
    }

    const conflict = await conflictQuery;

    if (conflict) {
      throw new Error(
        'A product or variant SKU already exists in this creator store.'
      );
    }
  }
});

// --------------------------------------------------
// 7. Query Update Validation & Normalization
// --------------------------------------------------

async function prepareProductQueryUpdate() {
  const options = this.getOptions() || {};

  this.setOptions({
    ...options,
    runValidators: true
  });

  const update = this.getUpdate();

  if (!isPlainObject(update)) {
    throw new Error('Invalid product update.');
  }

  removeImmutableUpdateFields(update);

  if (updateContainsPath(update, 'creatorId')) {
    throw new Error(
      'creatorId is immutable and cannot be changed.'
    );
  }

  if (updateContainsPath(update, 'tenantId')) {
    throw new Error(
      'tenantId is immutable and cannot be changed.'
    );
  }

  const originalFilter = this.getFilter() || {};

  if (
    !options.includeDeleted &&
    originalFilter.isDeleted === undefined
  ) {
    this.where({ isDeleted: false });
  }

  const lookupFilter = {
    ...originalFilter
  };

  if (
    !options.includeDeleted &&
    lookupFilter.isDeleted === undefined
  ) {
    lookupFilter.isDeleted = false;
  }

  const existingQuery = this.model
    .findOne(lookupFilter)
    .setOptions({
      includeDeleted: Boolean(options.includeDeleted)
    })
    .select(
      'tenantId creatorId name slug category subcategory description brand tags images imageUrl seo price compareAtPrice stock variants sku isDeleted deletedAt isActive'
    )
    .lean();

  if (options.session) {
    existingQuery.session(options.session);
  }

  const existing = await existingQuery;

  if (!existing) {
    return;
  }

  if (updateContainsPath(update, 'name')) {
    const cleanedName = stripControlChars(
      getUpdatedValue(update, 'name', existing.name || '')
    );
    setUpdateValue(update, 'name', cleanedName);

    if (!updateContainsPath(update, 'slug')) {
      setUpdateValue(
        update,
        'slug',
        normalizeSlug(existing.slug, cleanedName)
      );
    }
  }

  if (updateContainsPath(update, 'slug')) {
    const nextName = getUpdatedValue(update, 'name', existing.name || '');
    const rawSlug = getUpdatedValue(update, 'slug', existing.slug || '');
    setUpdateValue(update, 'slug', normalizeSlug(rawSlug, nextName));
  }

  if (updateContainsPath(update, 'category')) {
    setUpdateValue(
      update,
      'category',
      stripControlChars(getUpdatedValue(update, 'category', existing.category || ''))
    );
  }

  if (updateContainsPath(update, 'subcategory')) {
    setUpdateValue(
      update,
      'subcategory',
      stripControlChars(getUpdatedValue(update, 'subcategory', existing.subcategory || ''))
    );
  }

  if (updateContainsPath(update, 'description')) {
    setUpdateValue(
      update,
      'description',
      stripControlChars(getUpdatedValue(update, 'description', existing.description || ''))
    );
  }

  if (updateContainsPath(update, 'brand')) {
    setUpdateValue(
      update,
      'brand',
      stripControlChars(getUpdatedValue(update, 'brand', existing.brand || ''))
    );
  }

  if (updateContainsPath(update, 'tags')) {
    const rawTags = getUpdatedValue(update, 'tags', existing.tags || []);
    setUpdateValue(update, 'tags', normalizeTagsArray(rawTags));
  }

  if (
    updateContainsPath(update, 'images') ||
    updateContainsPath(update, 'imageUrl')
  ) {
    const nextImages = getUpdatedValue(
      update,
      'images',
      existing.images || []
    );
    const nextImageUrl = getUpdatedValue(
      update,
      'imageUrl',
      existing.imageUrl || ''
    );
    const normalizedMedia = normalizeImagesAndPrimary(
      nextImages,
      nextImageUrl
    );
    setUpdateValue(update, 'images', normalizedMedia.images);
    setUpdateValue(update, 'imageUrl', normalizedMedia.imageUrl);
  }

  if (
    updateContainsPath(update, 'seo') ||
    updateContainsPath(update, 'name') ||
    updateContainsPath(update, 'description') ||
    updateContainsPath(update, 'brand') ||
    updateContainsPath(update, 'category')
  ) {
    const nextName = getUpdatedValue(update, 'name', existing.name || '');
    const nextCategory = getUpdatedValue(update, 'category', existing.category || '');
    const nextDescription = getUpdatedValue(
      update,
      'description',
      existing.description || ''
    );
    const nextBrand = getUpdatedValue(update, 'brand', existing.brand || '');

    const mergedSeo = {
      ...(existing.seo || {}),
      ...(isPlainObject(update.seo) ? update.seo : {}),
      ...(update.$set && isPlainObject(update.$set.seo) ? update.$set.seo : {})
    };

    const dotTitle =
      (update.$set && update.$set['seo.title']) ?? update['seo.title'];
    const dotDesc =
      (update.$set && update.$set['seo.description']) ?? update['seo.description'];

    if (dotTitle !== undefined) mergedSeo.title = dotTitle;
    if (dotDesc !== undefined) mergedSeo.description = dotDesc;

    if (update.$set) {
      delete update.$set['seo.title'];
      delete update.$set['seo.description'];
    }
    delete update['seo.title'];
    delete update['seo.description'];

    setUpdateValue(
      update,
      'seo',
      buildSeo(mergedSeo, nextName, nextDescription, [
        nextName,
        nextBrand,
        nextCategory
      ])
    );
  }

  if (updateContainsPath(update, 'isDeleted')) {
    const nextDeleted = Boolean(
      getUpdatedValue(update, 'isDeleted', existing.isDeleted)
    );
    setUpdateValue(update, 'isDeleted', nextDeleted);
    if (nextDeleted) {
      setUpdateValue(update, 'isActive', false);
      setUpdateValue(
        update,
        'deletedAt',
        existing.deletedAt || new Date()
      );
    } else {
      setUpdateValue(update, 'deletedAt', null);
    }
  }

  const variantPaths = getUpdatePaths(update).filter(
    (path) =>
      path === 'variants' ||
      path.startsWith('variants.')
  );

  const incomingVariants =
    extractFullVariantsReplacement(update);

  if (
    variantPaths.length > 0 &&
    incomingVariants === null
  ) {
    throw new Error(
      'Variant updates must replace the complete variants array. Nested atomic variant updates are not supported.'
    );
  }

  if (
    updateContainsPath(update, 'stock') &&
    incomingVariants === null &&
    Array.isArray(existing.variants) &&
    existing.variants.length > 0
  ) {
    throw new Error(
      'Root stock cannot be changed directly when variants exist.'
    );
  }

  if (
    updateContainsPath(update, 'stock') &&
    incomingVariants === null &&
    (!Array.isArray(existing.variants) || existing.variants.length === 0)
  ) {
    const nextStock = getUpdatedValue(
      update,
      'stock',
      existing.stock ?? 0
    );
    if (!isSafeInteger(nextStock) || nextStock < 0) {
      throw new Error('Stock must be a non-negative safe integer.');
    }
  }

  const newPrice = getUpdatedValue(
    update,
    'price',
    existing.price
  );

  const newCompareAtPrice = getUpdatedValue(
    update,
    'compareAtPrice',
    existing.compareAtPrice || 0
  );

  if (
    !isSafeInteger(newPrice) ||
    newPrice < 1 ||
    newPrice > MAX_PRICE_MINOR_UNITS
  ) {
    throw new Error('Invalid product price.');
  }

  if (
    !isSafeInteger(newCompareAtPrice) ||
    newCompareAtPrice < 0 ||
    newCompareAtPrice > MAX_PRICE_MINOR_UNITS
  ) {
    throw new Error('Invalid compare-at price.');
  }

  if (
    newCompareAtPrice > 0 &&
    newCompareAtPrice < newPrice
  ) {
    throw new Error(
      'Compare-at price must be greater than or equal to selling price.'
    );
  }

  const newSku = normalizeSku(
    getUpdatedValue(update, 'sku', existing.sku)
  );

  if (!newSku || newSku.length < 2 || !SKU_REGEX.test(newSku)) {
    throw new Error('Invalid product SKU format.');
  }

  let finalVariantSkus = (existing.variants || []).map(
    (variant) => normalizeSku(variant.sku)
  );

  if (incomingVariants !== null) {
    const normalized = normalizeAndValidateVariants(
      incomingVariants,
      newPrice
    );

    finalVariantSkus = normalized.variantSkus;

    if (finalVariantSkus.includes(newSku)) {
      throw new Error(
        'Product SKU cannot match one of its variant SKUs.'
      );
    }

    setUpdateValue(
      update,
      'variants',
      normalized.normalizedVariants
    );

    setUpdateValue(
      update,
      'stock',
      normalized.totalStock
    );
  }

  if (finalVariantSkus.includes(newSku)) {
    throw new Error(
      'Product SKU cannot match one of its variant SKUs.'
    );
  }

  const skuRegistry = [
    ...new Set([newSku, ...finalVariantSkus])
  ];

  setUpdateValue(update, 'sku', newSku);
  setUpdateValue(update, 'skuRegistry', skuRegistry);

  const conflictQuery = this.model
    .findOne({
      tenantId: existing.tenantId,
      creatorId: existing.creatorId,
      _id: { $ne: existing._id },
      skuRegistry: { $in: skuRegistry }
    })
    .setOptions({ includeDeleted: true })
    .select('_id')
    .lean();

  if (options.session) {
    conflictQuery.session(options.session);
  }

  const conflict = await conflictQuery;

  if (conflict) {
    throw new Error(
      'A product or variant SKU already exists in this creator store.'
    );
  }
}

productSchema.pre(
  ['findOneAndUpdate', 'updateOne'],
  prepareProductQueryUpdate
);

// --------------------------------------------------
// 8. Disable Unsafe Bulk Update Paths
// --------------------------------------------------

productSchema.pre('updateMany', function () {
  throw new Error(
    'Bulk product updates are disabled. Use a dedicated product service.'
  );
});

productSchema.pre('replaceOne', function () {
  throw new Error(
    'replaceOne is disabled for products. Use validated document updates.'
  );
});

// --------------------------------------------------
// 9. Soft Delete Query Protection
// --------------------------------------------------

function applySoftDeleteFilter() {
  const options = this.getOptions
    ? this.getOptions() || {}
    : {};

  const filter = this.getFilter
    ? this.getFilter() || {}
    : {};

  if (
    !options.includeDeleted &&
    filter.isDeleted === undefined
  ) {
    this.where({ isDeleted: false });
  }
}

productSchema.pre(
  [
    'find',
    'findOne',
    'countDocuments',
    'distinct',
    'findOneAndDelete'
  ],
  applySoftDeleteFilter
);

productSchema.pre(
  ['deleteOne', 'deleteMany'],
  function () {
    throw new Error(
      'Physical product deletion is disabled. Use soft deletion.'
    );
  }
);

// --------------------------------------------------
// 10. Indexes
// --------------------------------------------------

productSchema.index(
  { tenantId: 1, creatorId: 1, skuRegistry: 1 },
  { unique: true }
);

productSchema.index(
  { tenantId: 1, slug: 1 },
  { unique: true }
);

productSchema.index({
  tenantId: 1,
  creatorId: 1,
  isDeleted: 1,
  isActive: 1,
  createdAt: -1
});

productSchema.index({
  tenantId: 1,
  category: 1,
  isActive: 1,
  isDeleted: 1
});

productSchema.index(
  {
    name: 'text',
    description: 'text',
    tags: 'text',
    brand: 'text',
    category: 'text'
  },
  {
    weights: {
      name: 10,
      tags: 6,
      brand: 4,
      category: 3,
      description: 1
    }
  }
);

// --------------------------------------------------
// 11. Model Export
// --------------------------------------------------

const Product =
  mongoose.models.Product ||
  mongoose.model('Product', productSchema);

module.exports = Product;

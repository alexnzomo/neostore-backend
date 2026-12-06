const express = require('express');
const Product = require('../models/Product');
const User = require('../models/User');
const Settings = require('../models/Settings');
const Order = require('../models/Order');
const { protect } = require('../middleware/auth');
const { allowRoles } = require('../middleware/roleCheck');
const { body, validationResult } = require('express-validator');
const { sanitizeBody } = require('../middleware/sanitize');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const WalletService = require('../services/walletService');
const Review = require('../models/Review');
const KYC = require('../models/KYC');

const axios = require('axios');

const router = express.Router();

// ========== Helper: Get sponsorship fee per day ==========
async function getSponsorshipFeePerDay() {
  const setting = await Settings.findOne({ key: 'sponsorshipFeePerDay' });
  return setting ? setting.value : 150; // default 150 KES/day (canonical)
}

// ========== Helper: Initiate M‑Pesa STK push ==========
async function initiateMpesaPayment(phoneNumber, amount, orderId) {
  const CONSUMER_KEY = process.env.CONSUMER_KEY;
  const CONSUMER_SECRET = process.env.CONSUMER_SECRET;
  const PASSKEY = process.env.PASSKEY || 'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919';
  const SHORTCODE = process.env.SHORTCODE || '174379';
  const CALLBACK_URL = process.env.CALLBACK_URL || 'https://your-ngrok-url.ngrok.io/callback';

  const auth = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString('base64');
  const MPESA_BASE_URL = process.env.MPESA_BASE_URL
    || (process.env.NODE_ENV === 'production'
      ? 'https://api.safaricom.co.ke'
      : 'https://sandbox.safaricom.co.ke');

  const tokenRes = await axios.get(
    `${MPESA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    { headers: { Authorization: `Basic ${auth}` } }
  );
  const token = tokenRes.data.access_token;

  let formattedPhone = phoneNumber.toString().replace(/\D/g, '');
  if (formattedPhone.startsWith('0')) formattedPhone = '254' + formattedPhone.slice(1);
  if (!formattedPhone.startsWith('254')) formattedPhone = '254' + formattedPhone;

  const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
  const password = Buffer.from(SHORTCODE + PASSKEY + timestamp).toString('base64');

  const response = await axios.post(
    `${MPESA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
    {
      BusinessShortCode: SHORTCODE,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      Amount: Math.round(amount),
      PartyA: formattedPhone,
      PartyB: SHORTCODE,
      PhoneNumber: formattedPhone,
      CallBackURL: CALLBACK_URL,
      AccountReference: `SPONSOR${orderId}`,
      TransactionDesc: 'Product sponsorship'
    },
    { headers: { Authorization: `Bearer ${token}` } }
  );
  return response.data;
}

// ========== Routes ==========

// Get all products (public)
router.get('/', async (req, res) => {
  try {
    console.log('Products route called with query:', req.query);
    const { category, subCategory, minPrice, maxPrice, search, sponsored } = req.query;
    let filter = { isDeleted: { $ne: true } };
    if (category && category !== 'all') filter.category = category;
    if (subCategory) filter.subCategory = subCategory;
    if (sponsored === 'true') filter.sponsored = true;
    if (search) filter.name = { $regex: search, $options: 'i' };
    if (minPrice || maxPrice) {
      filter.price = {};
      if (minPrice) filter.price.$gte = parseFloat(minPrice);
      if (maxPrice) filter.price.$lte = parseFloat(maxPrice);
    }
    let products = await Product.find(filter).sort({ sponsored: -1, createdAt: -1 });
    console.log(`Found ${products.length} products`);

    // Safe rating aggregation
    let productsWithRating = products.map(p => p.toObject());
    try {
      const productIds = products.map(p => p._id);
      if (productIds.length > 0) {
        const reviews = await Review.aggregate([
          { $match: { productId: { $in: productIds } } },
          { $group: { _id: '$productId', avg: { $avg: '$rating' }, count: { $sum: 1 } } }
        ]);
        const ratingMap = {};
        reviews.forEach(r => { ratingMap[r._id.toString()] = { avg: r.avg, count: r.count }; });

        productsWithRating = products.map(p => {
          const pId = p._id.toString();
          const pObj = p.toObject();
          pObj.averageRating = ratingMap[pId] ? ratingMap[pId].avg : 0;
          pObj.totalReviews = ratingMap[pId] ? ratingMap[pId].count : 0;
          return pObj;
        });
      }
    } catch (ratingErr) {
      console.error('Rating aggregation failed, returning products without ratings:', ratingErr.message);
    }

    res.json(productsWithRating);
  } catch (err) {
    console.error('Products fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get single product
router.get('/:id', async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product || product.isDeleted) {
      return res.status(404).json({ error: 'Product not found' });
    }
    res.json(product);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create product (vendor, admin, owner)
router.post('/', protect, allowRoles('vendor', 'admin', 'owner'), [
  sanitizeBody(['name', 'description']),
  body('name').trim().notEmpty().withMessage('Name is required'),
  body('description').trim().notEmpty().withMessage('Description is required'),
  body('price').isFloat({ min: 0 }).withMessage('Price must be a positive number'),
  body('salePrice').optional({ values: 'null' }).isFloat({ min: 0 }).withMessage('Sale price must be positive')
    .custom((value, { req }) => {
      if (value !== undefined && value >= req.body.price) {
        throw new Error('Sale price must be less than regular price');
      }
      return true;
    }),
  body('stock').isInt({ min: 0 }).withMessage('Stock must be a non‑negative integer'),
  body('shippingFee').isFloat({ min: 0 }).withMessage('Shipping fee must be positive'),
  body('imageUrl').isURL({ protocols: ['http', 'https'], require_protocol: true }).withMessage('Invalid image URL (http/https only)'),
  body('category').trim().notEmpty().withMessage('Category is required'),
  body('subCategory').optional({ values: 'null' }).trim().isLength({ max: 100 }).withMessage('Sub-category too long'),
  body('brand').optional().trim().isLength({ max: 100 }).withMessage('Brand too long'), 
  body('commissionOverride').optional({ values: 'null' }).isFloat({ min: 0, max: 100 }).withMessage('Commission must be between 0 and 100'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  try {
    const { name, description, price, salePrice, stock, shippingFee, imageUrl, category, commissionOverride, sponsored } = req.body;
    const productId = await Product.getNextProductId();
    const newProduct = new Product({
      productId,
      name,
      description,
      price,
      salePrice: salePrice || null,
      stock,
      shippingFee,
      imageUrl,
      category,
      subCategory: req.body.subCategory || null,      
      brand: req.body.brand || null,
      vendorId: req.user._id,
      vendorName: req.user.fullName,
      commissionOverride: commissionOverride || null,
      sponsored: sponsored || false
    });
    await newProduct.save();
    res.status(201).json(newProduct);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update product (vendor can update own, admin/owner any)
router.put('/:id', protect, 
  sanitizeBody(['name', 'description']),
  [
    body('name').optional().trim().notEmpty(),
    body('description').optional().trim().notEmpty(),
    body('price').optional().isFloat({ min: 0 }).withMessage('Price must be positive'),
    body('salePrice').optional({ values: 'null' }).isFloat({ min: 0 }).withMessage('Sale price must be positive')
      .custom((value, { req }) => {
        if (value !== undefined && req.body.price !== undefined && value >= req.body.price) {
          throw new Error('Sale price must be less than regular price');
        }
        return true;
      }),
    body('stock').optional().isInt({ min: 0 }).withMessage('Stock must be non‑negative'),
    body('shippingFee').optional().isFloat({ min: 0 }).withMessage('Shipping fee must be positive'),
    body('imageUrl').optional().isURL({ protocols: ['http', 'https'], require_protocol: true }).withMessage('Invalid image URL (http/https only)'),
    body('category').optional().trim().notEmpty(),
    body('subCategory').optional({ values: 'null' }).trim().isLength({ max: 100 }).withMessage('Sub-category too long'),    
    body('brand').optional().trim().isLength({ max: 100 }).withMessage('Brand too long'),
    body('commissionOverride').optional({ values: 'null' }).isFloat({ min: 0, max: 100 }).withMessage('Commission must be between 0 and 100'),
    body('sponsored').optional().isBoolean(),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    try {
      const product = await Product.findById(req.params.id);
      if (!product) return res.status(404).json({ error: 'Product not found' });
      const isAuthorized = (req.user.role === 'owner' || req.user.role === 'admin' || product.vendorId.toString() === req.user._id.toString());
      if (!isAuthorized) return res.status(403).json({ error: 'Not authorized' });
      
      // Explicitly set only allowed fields (safer than Object.assign)
      if (req.body.name !== undefined) product.name = req.body.name;
      if (req.body.description !== undefined) product.description = req.body.description;
      if (req.body.price !== undefined) product.price = req.body.price;
      if (req.body.salePrice !== undefined) product.salePrice = req.body.salePrice;
      if (req.body.stock !== undefined) product.stock = req.body.stock;
      if (req.body.shippingFee !== undefined) product.shippingFee = req.body.shippingFee;
      if (req.body.imageUrl !== undefined) product.imageUrl = req.body.imageUrl;
      if (req.body.category !== undefined) product.category = req.body.category;
      if (req.body.subCategory !== undefined) product.subCategory = req.body.subCategory;
      if (req.body.brand !== undefined) product.brand = req.body.brand;
      if (req.body.commissionOverride !== undefined) product.commissionOverride = req.body.commissionOverride;
      if (req.body.sponsored !== undefined) product.sponsored = req.body.sponsored;
      
      product.updatedAt = Date.now();
      await product.save();
      res.json(product);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Delete product (vendor can delete own, admin/owner any)
router.delete('/:id', protect, async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    // Authorization check
    const isAuthorized = (req.user.role === 'owner' || req.user.role === 'admin' || product.vendorId.toString() === req.user._id.toString());
    if (!isAuthorized) return res.status(403).json({ error: 'Not authorized' });

    // 🔴 FRAUD / OPERATIONAL CHECK: Prevent deletion if there are pending orders
    const pendingOrders = await Order.find({
      'items.productId': product._id,
      deliveryStatus: { $nin: ['delivered', 'cancelled'] }  // Any order not yet finished
    });

    if (pendingOrders.length > 0) {
      return res.status(400).json({
        error: `Cannot delete product because it has ${pendingOrders.length} pending order(s) (processing, shipped, out for delivery, or ready for pickup). Please fulfil or cancel these orders first.`
      });
    }

    // ✅ Soft delete
    product.isDeleted = true;
    product.deletedAt = new Date();
    await product.save();
    res.json({ message: 'Product archived successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== Sponsorship ==========

// Get sponsorship fee per day (public)
router.get('/sponsorship-fee', async (req, res) => {
  try {
    const fee = await getSponsorshipFeePerDay();
    res.json({ fee });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sponsor a product (vendor pays)
router.post('/:id/sponsor', protect, async (req, res) => {
  try {
    const { days, paymentMethod, phoneNumber } = req.body;
    if (!days || days <= 0) return res.status(400).json({ error: 'Invalid number of days' });

    // 🔴 NEW: Enforce minimum 4 days sponsorship
    if (days < 4) {
      return res.status(400).json({ error: 'Minimum sponsorship is 4 days' });
    }

    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const isAdmin = ['admin', 'owner'].includes(req.user.role);
    if (!isAdmin && product.vendorId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Not authorized to sponsor this product' });
    }

    const feePerDay = await getSponsorshipFeePerDay();
    const totalAmount = feePerDay * days;

    // 1. Wallet payment
    if (paymentMethod === 'wallet') {
      // Enforce KYC for wallet debits — matches /api/wallet/pay, /api/wallet/transfer,
      // and /api/withdrawals. Sponsorship shouldn't be a way to spend wallet funds
      // while KYC is pending or rejected.
      const kyc = await KYC.findOne({ userId: req.user._id });
      if (!kyc || kyc.status !== 'verified') {
        return res.status(403).json({
          error: 'KYC verification is required for wallet payments. Please complete KYC in your account settings or use Stripe/M-Pesa instead.'
        });
      }

      const user = await User.findById(req.user._id);
      if (user.walletBalance < totalAmount) {
        return res.status(400).json({ error: 'Insufficient wallet balance' });
      }
      const result = await WalletService.debit(
        req.user._id,
        totalAmount,
        `Sponsorship for ${product.name} (${days} days)`,
        product._id,
        'sponsorship'
      );
      product.sponsored = true;
      product.sponsoredUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
      await product.save();
      return res.json({
        success: true,
        product,
        transaction: result.transaction,
        message: `Product sponsored for ${days} days using wallet.`
      });
    }

    // 2. Stripe payment
    if (paymentMethod === 'stripe') {
      // 🔴 KILL SWITCH: Block Stripe sponsorship when Card is disabled
      const cardEnabledSetting = await Settings.findOne({ key: 'card_enabled' });
      const cardEnabled = cardEnabledSetting ? cardEnabledSetting.value === 'true' : true;
      
      if (!cardEnabled) {
        return res.status(400).json({
          error: 'Card payments are currently disabled. Please use wallet or M-Pesa for sponsorship.'
        });
      }      
      const paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(totalAmount * 100),
        currency: 'kes',
        metadata: {
          productId: product._id.toString(),
          userId: req.user._id.toString(),
          days: days.toString(),
          type: 'sponsorship'
        }
      });
      return res.json({
        success: true,
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        amount: totalAmount
      });
    }

    // 3. Paystack payment
    if (paymentMethod === 'paystack') {
      // Kill switch
      const psSetting = await Settings.findOne({ key: 'paystack_enabled' });
      if (psSetting && psSetting.value !== 'true') {
        return res.status(400).json({ error: 'Card payments are currently disabled.' });
      }

      const reference = `SPONSOR-${product._id}-${Date.now()}`;
      const FRONTEND_URL = process.env.FRONTEND_URL || 'https://www.mwechestore.com';

      try {
        const paystackRes = await axios.post(
          'https://api.paystack.co/transaction/initialize',
          {
            email: req.user.email,
            amount: Math.round(totalAmount * 100),
            currency: 'KES',
            reference,
            callback_url: `${FRONTEND_URL}/vendor.html?paystack=success`,
            metadata: {
              type: 'sponsorship',
              productId: product._id.toString(),
              userId: req.user._id.toString(),
              days: days.toString(),
              amount: totalAmount.toString()
            }
          },
          {
            headers: {
              Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
              'Content-Type': 'application/json'
            }
          }
        );

        if (!paystackRes.data || !paystackRes.data.status) {
          console.error('Paystack sponsorship init failed:', paystackRes.data);
          return res.status(502).json({ error: 'Failed to initialize Paystack payment' });
        }

        // Create pending sponsorship request so the webhook can activate it
        const SponsorshipRequest = require('../models/SponsorshipRequest');
        await SponsorshipRequest.create({
          productId: product._id,
          userId: req.user._id,
          days,
          merchantRequestId: reference,
          status: 'pending'
        });

        return res.json({
          success: true,
          authorizationUrl: paystackRes.data.data.authorization_url,
          reference
        });
      } catch (err) {
        console.error('Paystack sponsorship init error:', err.response?.data || err.message);
        return res.status(502).json({ error: 'Paystack unavailable. Please try again or use M-Pesa.' });
      }
    }

    // 4. M‑Pesa payment
    if (paymentMethod === 'mpesa') {
      if (!phoneNumber) return res.status(400).json({ error: 'Phone number required for M‑Pesa' });
      const mpesaResponse = await initiateMpesaPayment(phoneNumber, totalAmount, product._id);
      if (mpesaResponse.ResponseCode === '0') {
        // Save pending sponsorship request
        const SponsorshipRequest = require('../models/SponsorshipRequest');
        await SponsorshipRequest.create({
          productId: product._id,
          userId: req.user._id,
          days,
          merchantRequestId: mpesaResponse.MerchantRequestID,
          status: 'pending'
        });
        return res.json({
          success: true,
          message: 'M‑Pesa STK push sent. Please complete payment on your phone.',
          merchantRequestId: mpesaResponse.MerchantRequestID
        });
      } else {
        return res.status(400).json({ error: 'Failed to initiate M‑Pesa payment' });
      }
    }

    return res.status(400).json({ error: 'Invalid payment method' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
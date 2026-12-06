const express = require('express');
const Category = require('../models/Category');
const { protect } = require('../middleware/auth');
const { allowRoles } = require('../middleware/roleCheck');
const { body, validationResult } = require('express-validator');

const router = express.Router();

// Get all categories (public)
router.get('/', async (req, res) => {
  try {
    const categories = await Category.find().sort({ name: 1 });
    res.json(categories);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create category (admin/owner only) with validation
router.post('/', 
  protect, 
  allowRoles('admin', 'owner'),
  [
    body('name').trim().notEmpty().withMessage('Category name is required'),
    body('commission')
      .isFloat({ min: 0, max: 100 })
      .withMessage('Commission must be a number between 0 and 100')
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    try {
      const { name, commission, subCategories } = req.body;
      const existing = await Category.findOne({ name });
      if (existing) return res.status(400).json({ error: 'Category already exists' });

      // Validate subCategories if provided
      let cleanSubs = [];
      if (subCategories !== undefined) {
        if (!Array.isArray(subCategories)) {
          return res.status(400).json({ error: 'subCategories must be an array' });
        }
        cleanSubs = Array.from(new Set(
          subCategories
            .filter(s => typeof s === 'string')
            .map(s => s.trim())
            .filter(s => s.length > 0 && s.length <= 100)
        ));
      }

      const category = new Category({ name, commission, subCategories: cleanSubs });
      await category.save();
      res.status(201).json(category);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Update category (admin/owner only) with validation
router.put('/:id', 
  protect, 
  allowRoles('admin', 'owner'),
  [
    body('name').optional().trim().notEmpty().withMessage('Category name cannot be empty'),
    body('commission')
      .optional()
      .isFloat({ min: 0, max: 100 })
      .withMessage('Commission must be a number between 0 and 100')
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    try {
      const { name, commission, subCategories } = req.body;
      const category = await Category.findById(req.params.id);
      if (!category) return res.status(404).json({ error: 'Category not found' });
      
      const oldName = category.name;
      let nameChanged = false;

      if (name && name !== oldName) {
        category.name = name;
        nameChanged = true;
      }
      
      if (commission !== undefined) category.commission = commission;

      if (subCategories !== undefined) {
        if (!Array.isArray(subCategories)) {
          return res.status(400).json({ error: 'subCategories must be an array' });
        }
        category.subCategories = Array.from(new Set(
          subCategories
            .filter(s => typeof s === 'string')
            .map(s => s.trim())
            .filter(s => s.length > 0 && s.length <= 100)
        ));
      }

      category.updatedAt = Date.now();
      
      await category.save();

      // 🔴 FIX: Cascade the rename to all products using the old name
      if (nameChanged) {
        const Product = require('../models/Product');
        await Product.updateMany(
          { category: oldName },
          { $set: { category: name } }
        );
        console.log(`✅ Cascaded category rename "${oldName}" → "${name}"`);
      }
      
      res.json(category);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Delete category (admin/owner only)
router.delete('/:id', protect, allowRoles('admin', 'owner'), async (req, res) => {
  try {
    const category = await Category.findById(req.params.id);
    if (!category) return res.status(404).json({ error: 'Category not found' });
    await category.deleteOne();
    res.json({ message: 'Category deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
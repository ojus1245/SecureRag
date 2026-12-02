const mongoose = require('mongoose');
const config = require('../config/config');
const Role = require('../models/Role');
const User = require('../models/User');

async function seedAdmin() {
  const adminPassword = process.env.ADMIN_PASSWORD || '';
  if (adminPassword.length < 12) {
    console.error('Set ADMIN_PASSWORD (at least 12 characters) in the environment first.');
    process.exit(1);
  }

  try {
    await mongoose.connect(config.mongodb.uri, config.mongodb.options);
    console.log('Connected to MongoDB.');

    const adminRole = await Role.findOne({ name: 'admin' });
    if (!adminRole) {
      console.error('Admin role not found');
      process.exit(1);
    }

    let admin = await User.findOne({ username: 'admin' });
    if (!admin) {
      admin = new User({
        username: 'admin',
        email: (process.env.ADMIN_EMAIL || 'admin@securerag.com').trim().toLowerCase(),
        password: adminPassword,
        fullName: 'System Administrator',
        department: 'Security & Compliance',
        securityClearance: 'restricted',
        role: adminRole._id,
        isActive: true
      });
      await admin.save();
      console.log('✅ Admin user created: admin');
    } else {
      console.log('Admin user already exists.');
    }
  } catch (err) {
    console.error('Seed admin error:', err);
  } finally {
    await mongoose.disconnect();
  }
}

seedAdmin();


const mongoose = require('mongoose');
const config = require('./config');
const logger = require('../utils/logger');

/**
 * Database connection manager
 */
class DatabaseManager {
  constructor() {
    this.isConnected = false;
    this.retryCount = 0;
    this.maxRetries = 5;
    this.retryDelay = 5000; // 5 seconds
  }

  /**
   * Connect to MongoDB
   */
  async connect() {
    try {
      logger.info('Connecting to MongoDB...');

      // Set mongoose options
      mongoose.set('strictQuery', false);
      
      // Connect to MongoDB
      await mongoose.connect(config.mongodb.uri, config.mongodb.options);

      this.isConnected = true;
      this.retryCount = 0;
      
      logger.info('✅ MongoDB connected successfully');
      logger.info(`Database: ${mongoose.connection.name}`);
      logger.info(`Host: ${mongoose.connection.host}`);

      // Set up connection event handlers
      this.setupEventHandlers();

      // Create indexes
      await this.createIndexes();

      // Seed default roles and users
      await this.seedDefaultRoles();
      await this.seedDefaultUsers();

      return mongoose.connection;
    } catch (error) {
      logger.error('MongoDB connection failed:', error);
      
      // Retry logic
      if (this.retryCount < this.maxRetries) {
        this.retryCount++;
        logger.info(`Retrying connection (${this.retryCount}/${this.maxRetries}) in ${this.retryDelay/1000}s...`);
        
        await new Promise(resolve => setTimeout(resolve, this.retryDelay));
        return this.connect();
      }
      
      logger.error('Max retries reached. Exiting...');
      process.exit(1);
    }
  }

  /**
   * Set up connection event handlers
   */
  setupEventHandlers() {
    mongoose.connection.on('connected', () => {
      logger.info('Mongoose connected to MongoDB');
    });

    mongoose.connection.on('error', (err) => {
      logger.error('Mongoose connection error:', err);
    });

    mongoose.connection.on('disconnected', () => {
      logger.warn('Mongoose disconnected from MongoDB');
      this.isConnected = false;
    });

    mongoose.connection.on('reconnected', () => {
      logger.info('Mongoose reconnected to MongoDB');
      this.isConnected = true;
    });

    // Handle process termination
    process.on('SIGINT', async () => {
      await this.disconnect();
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      await this.disconnect();
      process.exit(0);
    });
  }

  /**
   * Create database indexes
   */
  async createIndexes() {
    try {
      logger.info('Creating database indexes...');

      const User = require('../models/User');
      const Role = require('../models/Role');
      const Document = require('../models/Document');
      const DocumentACL = require('../models/DocumentACL');
      const AuditLog = require('../models/AuditLog');

      // User indexes
      await User.collection.createIndex({ email: 1 }, { unique: true });
      await User.collection.createIndex({ username: 1 }, { unique: true });
      await User.collection.createIndex({ department: 1 });
      await User.collection.createIndex({ role: 1 });
      await User.collection.createIndex({ isActive: 1 });

      // Role indexes
      await Role.collection.createIndex({ name: 1 }, { unique: true });
      await Role.collection.createIndex({ isActive: 1 });

      // Document indexes
      await Document.collection.createIndex({ owner: 1, createdAt: -1 });
      await Document.collection.createIndex({ department: 1, classification: 1 });
      await Document.collection.createIndex({ tags: 1 });
      await Document.collection.createIndex({ status: 1 });
      await Document.collection.createIndex({ title: 'text', content: 'text' });
      await Document.collection.createIndex({ vectorId: 1 }, { unique: true });

      // DocumentACL indexes
      await DocumentACL.collection.createIndex({ document: 1, user: 1 }, { unique: true });
      await DocumentACL.collection.createIndex({ user: 1, isActive: 1 });
      await DocumentACL.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

      // AuditLog indexes
      await AuditLog.collection.createIndex({ timestamp: -1 });
      await AuditLog.collection.createIndex({ userId: 1, action: 1 });
      await AuditLog.collection.createIndex({ resourceType: 1, resourceId: 1 });
      await AuditLog.collection.createIndex({ status: 1, timestamp: -1 });

      logger.info('✅ Database indexes created successfully');
    } catch (error) {
      logger.error('Failed to create indexes:', error);
      // Don't throw - indexes can be created later
    }
  }

  /**
   * Seed default roles
   */
  async seedDefaultRoles() {
    try {
      logger.info('Verifying default roles and permissions...');
      const Role = require('../models/Role');
      const defaultRoles = Role.getDefaultRoles();

      for (const roleData of defaultRoles) {
        await Role.updateOne(
          { name: roleData.name },
          { $set: roleData },
          { upsert: true }
        );
      }

      logger.info('✅ Default roles verified and synchronized successfully');
    } catch (error) {
      logger.error('Failed to seed default roles:', error);
    }
  }

  /**
   * Create the first real administrator from ADMIN_EMAIL / ADMIN_PASSWORD (ignoring demo admin@securerag.com),
   * and in production deactivate the demo admin once another active admin exists.
   */
  async seedAdminFromEnv(User, Role) {
    const DEMO_ADMIN_EMAIL = 'admin@securerag.com';
    const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD || '';

    const adminRole = await Role.findOne({ name: 'admin' });
    if (!adminRole) return;

    const hasRealAdmin = await User.exists({
      role: adminRole._id,
      isActive: true,
      email: { $ne: DEMO_ADMIN_EMAIL }
    });

    if (!hasRealAdmin && email && password) {
      if (password.length < 12) {
        logger.warn('ADMIN_PASSWORD must be at least 12 characters; first admin was not created');
      } else {
        const existingByEmail = await User.findOne({ email });
        if (!existingByEmail) {
          let username = (process.env.ADMIN_USERNAME || '').trim();
          if (!username) {
            const adminUsernameTaken = await User.exists({ username: 'admin' });
            username = adminUsernameTaken ? 'admin_owner' : 'admin';
          }
          await new User({
            username,
            email,
            password,
            fullName: 'System Administrator',
            department: 'Security & Compliance',
            securityClearance: 'restricted',
            role: adminRole._id,
            isActive: true
          }).save();
          logger.info(`First administrator created: ${email}`);
        }
      }
    }

    // Never leave zero active admins: only deactivate demo admin in production when another active admin exists
    if (process.env.NODE_ENV === 'production' && email !== DEMO_ADMIN_EMAIL) {
      const otherActiveAdminExists = await User.exists({
        role: adminRole._id,
        isActive: true,
        email: { $ne: DEMO_ADMIN_EMAIL }
      });
      if (otherActiveAdminExists) {
        const res = await User.updateOne(
          { email: DEMO_ADMIN_EMAIL, isActive: true },
          { $set: { isActive: false }, $inc: { tokenVersion: 1 } }
        );
        if (res.modifiedCount > 0) {
          logger.info('Deactivated demo admin account in production');
        }
      }
    }
  }

  /**
   * Seed default demo users for all roles (admin, manager, analyst, auditor, viewer)
   */
  async seedDefaultUsers() {
    try {
      const User = require('../models/User');
      const Role = require('../models/Role');

      // The first administrator comes from the environment, never from source code
      await this.seedAdminFromEnv(User, Role);

      // Demo accounts have well-known passwords: only create them when explicitly asked
      if (process.env.SEED_DEMO_USERS !== 'true') {
        return;
      }

      const isProd = process.env.NODE_ENV === 'production';

      const defaultAccounts = [
        {
          username: 'admin',
          email: 'admin@securerag.com',
          password: 'Admin@123456',
          fullName: 'System Administrator',
          department: 'Security & Compliance',
          securityClearance: 'restricted',
          roleName: 'admin'
        },
        {
          username: 'manager_sarah',
          email: 'sarah.manager@securerag.com',
          password: 'User@123456',
          fullName: 'Sarah Jenkins',
          department: 'Operations',
          securityClearance: 'confidential',
          roleName: 'manager'
        },
        {
          username: 'analyst_david',
          email: 'david.analyst@securerag.com',
          password: 'User@123456',
          fullName: 'David Chen',
          department: 'Security & Compliance',
          securityClearance: 'confidential',
          roleName: 'analyst'
        },
        {
          username: 'auditor_elena',
          email: 'elena.auditor@securerag.com',
          password: 'User@123456',
          fullName: 'Elena Rostova',
          department: 'Internal Audit',
          securityClearance: 'restricted',
          roleName: 'auditor'
        },
        {
          username: 'viewer_kevin',
          email: 'kevin.viewer@securerag.com',
          password: 'User@123456',
          fullName: 'Kevin Patel',
          department: 'IT',
          securityClearance: 'internal',
          roleName: 'viewer'
        }
      ];

      for (const account of defaultAccounts) {
        if (isProd && account.email === 'admin@securerag.com') {
          continue;
        }
        const role = await Role.findOne({ name: account.roleName });
        if (!role) {
          logger.warn(`Role ${account.roleName} not found during user seeding`);
          continue;
        }

        const existing = await User.findOne({
          $or: [{ username: account.username }, { email: account.email }]
        });

        if (!existing) {
          const newUser = new User({
            username: account.username,
            email: account.email,
            password: account.password,
            fullName: account.fullName,
            department: account.department,
            securityClearance: account.securityClearance,
            role: role._id,
            isActive: true
          });
          await newUser.save();
          logger.info(`✅ Default user created: ${account.email} (${account.roleName})`);
        }
      }
    } catch (error) {
      logger.error('Failed to seed default users:', error);
    }
  }

  /**
   * Disconnect from MongoDB
   */
  async disconnect() {
    try {
      if (this.isConnected) {
        await mongoose.disconnect();
        this.isConnected = false;
        logger.info('Disconnected from MongoDB');
      }
    } catch (error) {
      logger.error('Failed to disconnect from MongoDB:', error);
      throw error;
    }
  }

  /**
   * Check database health
   */
  async checkHealth() {
    try {
      if (!this.isConnected) {
        return { status: 'disconnected' };
      }

      const admin = mongoose.connection.db.admin();
      const result = await admin.ping();
      
      return {
        status: 'connected',
        ping: result,
        database: mongoose.connection.name,
        host: mongoose.connection.host,
        port: mongoose.connection.port
      };
    } catch (error) {
      logger.error('Database health check failed:', error);
      return {
        status: 'error',
        error: error.message
      };
    }
  }
}

module.exports = new DatabaseManager();
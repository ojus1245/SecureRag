const DocumentACL = require('../models/DocumentACL');

const CLEARANCE_LEVELS = ['public', 'internal', 'confidential', 'restricted'];

function isAdmin(user) {
  const roleName = typeof user?.role === 'string' ? user.role : user?.role?.name;
  return roleName === 'admin';
}

function getAllowedClassifications(securityClearance) {
  const idx = CLEARANCE_LEVELS.indexOf(securityClearance);
  return CLEARANCE_LEVELS.slice(0, idx >= 0 ? idx + 1 : 1);
}

async function getActiveAclDocumentIds(userId) {
  return DocumentACL.find({
    user: userId,
    isActive: true,
    $or: [
      { expiresAt: { $gt: new Date() } },
      { expiresAt: null }
    ]
  }).distinct('document');
}

/**
 * Build MongoDB query filter representing all documents the user may read.
 * Returns {} for admin (full access).
 */
function buildAccessFilter(user, aclDocumentIds = []) {
  if (!user) return { _id: null };
  if (isAdmin(user)) return {};

  const allowedClassifications = getAllowedClassifications(user.securityClearance);
  const orClauses = [
    { owner: user._id },
    { classification: 'public' }
  ];

  if (user.department) {
    orClauses.push({
      department: user.department,
      classification: { $in: allowedClassifications }
    });
  }

  if (aclDocumentIds && aclDocumentIds.length > 0) {
    orClauses.push({ _id: { $in: aclDocumentIds } });
  }

  return { $or: orClauses };
}

/**
 * Synchronous single-document check matching buildAccessFilter rules.
 */
function canAccessDocument(user, document, aclEntry = null) {
  if (!user || !document) return false;
  if (isAdmin(user)) return true;

  const ownerId = document.owner?._id || document.owner;
  if (ownerId && user._id && ownerId.toString() === user._id.toString()) {
    return true;
  }

  if (aclEntry && (typeof aclEntry.isValid !== 'function' || aclEntry.isValid())) {
    return true;
  }

  if (document.classification === 'public') {
    return true;
  }

  if (user.department && document.department === user.department) {
    const userIdx = CLEARANCE_LEVELS.indexOf(user.securityClearance);
    const docIdx = CLEARANCE_LEVELS.indexOf(document.classification);
    return userIdx >= 0 && docIdx >= 0 && userIdx >= docIdx;
  }

  return false;
}

module.exports = {
  CLEARANCE_LEVELS,
  isAdmin,
  getAllowedClassifications,
  getActiveAclDocumentIds,
  buildAccessFilter,
  canAccessDocument
};

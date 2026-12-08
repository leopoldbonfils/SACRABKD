const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { Op } = require('sequelize');
const User = require('../models/User');
const { BCRYPT_ROUNDS, validatePassword } = require('../config/security');
const {
  ROLES,
  MEMBERSHIP_STATUSES,
  PUBLIC_DEFAULT_ROLE,
  PUBLIC_DEFAULT_STATUS,
  canAssignRole,
  canManageAccount,
} = require('../utils/roles');
const { pick, isValidEmail, isNonEmptyString } = require('../utils/pick');

// Profile fields staff may edit on a member record (role/status/password are handled separately).
const PROFILE_FIELDS = ['name', 'email', 'university', 'department', 'studyYear', 'initials', 'avatarBg'];
// Fields accepted from the PUBLIC membership application form (ISS-002).
const APPLICATION_FIELDS = ['name', 'email', 'university', 'department', 'studyYear'];

const AVATAR_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#7c3aed', '#db2777', '#06b6d4', '#4b5563'];
const initialsOf = (name) => name.split(' ').filter(Boolean).map((n) => n[0]).join('').toUpperCase().substring(0, 2);
const randomColor = () => AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];

/** Shared guard for actions that change another account. Returns an error response or null. */
const denyIfCannotManage = (req, res, target) => {
  if (target.id === req.user.id) {
    res.status(403).json({ message: 'You cannot change your own role or membership status' });
    return true;
  }
  if (!canManageAccount(req.user, target)) {
    res.status(403).json({ message: 'You do not have permission to manage this account' });
    return true;
  }
  return false;
};

// @desc    Get all members
// @route   GET /api/members
// @access  Private (Admin/Editor)
exports.getAll = async (req, res) => {
  const { search, role, status } = req.query;

  try {
    const whereConditions = {};

    // Standard members list should exclude super_admins or list everyone depending on search
    if (search) {
      whereConditions[Op.or] = [
        { name: { [Op.iLike]: `%${search}%` } },
        { email: { [Op.iLike]: `%${search}%` } },
        { university: { [Op.iLike]: `%${search}%` } },
        { department: { [Op.iLike]: `%${search}%` } }
      ];
    }

    if (role) {
      whereConditions.role = role;
    }

    if (status) {
      whereConditions.membershipStatus = status;
    }

    const members = await User.findAll({
      where: whereConditions,
      order: [['createdAt', 'DESC']]
    });

    res.json(members);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get member by ID
// @route   GET /api/members/:id
// @access  Private (Admin/Editor)
exports.getById = async (req, res) => {
  try {
    const member = await User.findByPk(req.params.id);
    if (!member) {
      return res.status(404).json({ message: 'Member not found' });
    }
    res.json(member);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Public membership application (ISS-002)
// @route   POST /api/members/apply
// @access  Public (rate limited)
exports.apply = async (req, res) => {
  // Only the applicant fields are read. Any role, membershipStatus or password in the
  // request body is ignored; applicants are always ordinary, pending members.
  const data = pick(req.body, APPLICATION_FIELDS);

  if (!isNonEmptyString(data.name)) return res.status(400).json({ message: 'Name is required' });
  if (!isValidEmail(data.email)) return res.status(400).json({ message: 'A valid email address is required' });
  for (const f of ['university', 'department', 'studyYear']) {
    if (data[f] !== undefined && (typeof data[f] !== 'string' || data[f].length > 255)) {
      return res.status(400).json({ message: `Invalid ${f}` });
    }
  }

  try {
    const existing = await User.findOne({ where: { email: data.email } });
    if (existing) {
      return res.status(400).json({ message: 'User already exists with this email' });
    }

    // Applicants cannot sign in: they get a random, never-disclosed password hash.
    const unusablePassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), BCRYPT_ROUNDS);

    await User.create({
      ...data,
      name: data.name.trim(),
      password: unusablePassword,
      role: PUBLIC_DEFAULT_ROLE,
      membershipStatus: PUBLIC_DEFAULT_STATUS,
      initials: initialsOf(data.name),
      avatarBg: randomColor()
    });

    res.status(201).json({ message: 'Membership application received' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create new member manually (staff)
// @route   POST /api/members
// @access  Private (Admin/Editor)
exports.create = async (req, res) => {
  const data = pick(req.body, [...PROFILE_FIELDS, 'password', 'role', 'membershipStatus']);
  const role = data.role || 'user';
  const membershipStatus = data.membershipStatus || 'pending';

  if (!isNonEmptyString(data.name)) return res.status(400).json({ message: 'Name is required' });
  if (!isValidEmail(data.email)) return res.status(400).json({ message: 'A valid email address is required' });
  if (!ROLES.includes(role)) return res.status(400).json({ message: 'Invalid role' });
  if (!MEMBERSHIP_STATUSES.includes(membershipStatus)) return res.status(400).json({ message: 'Invalid membership status' });

  // ISS-007: any staff member may add an ordinary member; other roles need permission to assign them.
  if (role !== 'user' && !canAssignRole(req.user, role)) {
    return res.status(403).json({ message: 'You do not have permission to assign this role' });
  }
  if (data.password !== undefined) {
    const passwordError = validatePassword(data.password);
    if (passwordError) return res.status(400).json({ message: passwordError });
  }

  try {
    const existing = await User.findOne({ where: { email: data.email } });
    if (existing) {
      return res.status(400).json({ message: 'User already exists with this email' });
    }

    const hashedPassword = await bcrypt.hash(data.password || 'sacra123', BCRYPT_ROUNDS); // default password if none provided (ISS-011b, Phase 3)

    const member = await User.create({
      ...pick(data, PROFILE_FIELDS),
      password: hashedPassword,
      role,
      membershipStatus,
      initials: data.initials || initialsOf(data.name),
      avatarBg: data.avatarBg || randomColor()
    });

    res.status(201).json(member);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update a member
// @route   PUT /api/members/:id
// @access  Private (Admin/Editor)
exports.update = async (req, res) => {
  try {
    const member = await User.findByPk(req.params.id);

    if (!member) {
      return res.status(404).json({ message: 'Member not found' });
    }

    const isSelf = member.id === req.user.id;
    if (!isSelf && !canManageAccount(req.user, member)) {
      return res.status(403).json({ message: 'You do not have permission to manage this account' });
    }

    // ISS-007: explicit allow-list instead of member.update(req.body)
    const data = pick(req.body, PROFILE_FIELDS);

    if (data.name !== undefined && !isNonEmptyString(data.name)) return res.status(400).json({ message: 'Name is required' });
    if (data.email !== undefined && !isValidEmail(data.email)) return res.status(400).json({ message: 'A valid email address is required' });

    if (req.body.role !== undefined && req.body.role !== member.role) {
      if (isSelf) return res.status(403).json({ message: 'You cannot change your own role or membership status' });
      if (!ROLES.includes(req.body.role)) return res.status(400).json({ message: 'Invalid role' });
      if (!canAssignRole(req.user, req.body.role)) {
        return res.status(403).json({ message: 'You do not have permission to assign this role' });
      }
      data.role = req.body.role;
    }

    if (req.body.membershipStatus !== undefined && req.body.membershipStatus !== member.membershipStatus) {
      if (isSelf) return res.status(403).json({ message: 'You cannot change your own role or membership status' });
      if (!MEMBERSHIP_STATUSES.includes(req.body.membershipStatus)) {
        return res.status(400).json({ message: 'Invalid membership status' });
      }
      data.membershipStatus = req.body.membershipStatus;
    }

    if (req.body.password !== undefined) {
      // Setting another account's password is reserved for admins; users change their own via /auth.
      if (isSelf || !['admin', 'super_admin'].includes(req.user.role)) {
        return res.status(403).json({ message: 'You do not have permission to set this password' });
      }
      const passwordError = validatePassword(req.body.password);
      if (passwordError) return res.status(400).json({ message: passwordError });
      data.password = await bcrypt.hash(req.body.password, BCRYPT_ROUNDS);
    }

    await member.update(data);
    res.json(member);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete a member
// @route   DELETE /api/members/:id
// @access  Private (Admin/Editor)
exports.remove = async (req, res) => {
  try {
    const member = await User.findByPk(req.params.id);

    if (!member) {
      return res.status(404).json({ message: 'Member not found' });
    }
    if (denyIfCannotManage(req, res, member)) return;

    await member.destroy();
    res.json({ message: 'Member deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all membership requests (pending status)
// @route   GET /api/members/requests
// @access  Private (Admin/Editor)
exports.getRequests = async (req, res) => {
  try {
    const requests = await User.findAll({
      where: { membershipStatus: 'pending' },
      order: [['createdAt', 'DESC']]
    });
    res.json(requests);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Approve membership request
// @route   PATCH /api/members/requests/:id/approve
// @access  Private (Admin/Editor)
exports.approveRequest = async (req, res) => {
  try {
    const member = await User.findByPk(req.params.id);

    if (!member) {
      return res.status(404).json({ message: 'Member request not found' });
    }
    if (denyIfCannotManage(req, res, member)) return;

    member.membershipStatus = 'active';
    await member.save();

    res.json(member);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Reject membership request
// @route   PATCH /api/members/requests/:id/reject
// @access  Private (Admin/Editor)
exports.rejectRequest = async (req, res) => {
  try {
    const member = await User.findByPk(req.params.id);

    if (!member) {
      return res.status(404).json({ message: 'Member request not found' });
    }
    if (denyIfCannotManage(req, res, member)) return;

    // Set to inactive on rejection
    member.membershipStatus = 'inactive';
    await member.save();

    res.json(member);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update member status directly
// @route   PATCH /api/members/:id/status
// @access  Private (Admin/Editor)
exports.updateStatus = async (req, res) => {
  const { status } = req.body || {};

  if (!MEMBERSHIP_STATUSES.includes(status)) {
    return res.status(400).json({ message: 'Invalid membership status' });
  }

  try {
    const member = await User.findByPk(req.params.id);

    if (!member) {
      return res.status(404).json({ message: 'Member not found' });
    }
    if (denyIfCannotManage(req, res, member)) return;

    member.membershipStatus = status;
    await member.save();

    res.json(member);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

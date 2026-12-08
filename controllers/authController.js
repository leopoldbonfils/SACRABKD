const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { Op } = require('sequelize');
const User = require('../models/User');
const {
  getJwtSecret,
  getJwtExpiresIn,
  JWT_ALGORITHM,
  validatePassword,
  BCRYPT_ROUNDS,
  getAdminPublicUrl,
} = require('../config/security');
const { PUBLIC_DEFAULT_ROLE, PUBLIC_DEFAULT_STATUS } = require('../utils/roles');
const { isValidEmail, isNonEmptyString } = require('../utils/pick');
const { sendEmail, maskEmail } = require('../utils/mailer');

const RESET_TOKEN_TTL_MINUTES = 30;
const GENERIC_RESET_RESPONSE = {
  message: 'If an account exists for that email address, a password reset link has been sent.',
};

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Helper function to sign JWT tokens (ISS-004: no hardcoded fallback secret)
const generateToken = (id) => {
  return jwt.sign({ id }, getJwtSecret(), { expiresIn: getJwtExpiresIn(), algorithm: JWT_ALGORITHM });
};

const publicUser = (user) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  membershipStatus: user.membershipStatus,
  university: user.university,
  department: user.department,
  studyYear: user.studyYear,
  initials: user.initials,
  avatarBg: user.avatarBg
});

// @desc    Auth user & get token
// @route   POST /api/auth/login
// @access  Public
exports.login = async (req, res) => {
  const { email, password } = req.body;

  try {
    // ISS-006: the password hash is only loaded here, where it is genuinely needed.
    const user = await User.scope('withSecrets').findOne({ where: { email } });

    if (!user) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    if (user.membershipStatus === 'banned') {
      return res.status(403).json({ message: 'Your account has been banned' });
    }

    res.json({
      user: publicUser(user),
      token: generateToken(user.id)
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Does the actual reset work after the HTTP response has been sent, so that the response
 * (content and timing) is the same whether or not the account exists (ISS-003 / ISS-029).
 */
const processResetRequest = async (email) => {
  const { url: adminUrl, reason } = getAdminPublicUrl();
  if (!adminUrl) {
    // Fail safely: never send a broken or localhost link.
    console.error(`[password-reset] configuration error: ${reason}. No reset email was sent.`);
    return;
  }

  const user = await User.scope('withSecrets').findOne({ where: { email } });
  if (!user || user.membershipStatus === 'banned') return;

  const resetToken = crypto.randomBytes(32).toString('hex');
  user.resetPasswordToken = sha256(resetToken); // only the hash is stored
  user.resetPasswordExpire = new Date(Date.now() + RESET_TOKEN_TTL_MINUTES * 60 * 1000);
  await user.save();

  const link = `${adminUrl}/reset-password?token=${resetToken}`;
  try {
    await sendEmail({
      to: user.email,
      toName: user.name,
      subject: 'Reset your SACRA password',
      htmlContent: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #1d4ed8;">Password reset request</h2>
          <p>We received a request to reset the password for your SACRA account.</p>
          <p><a href="${link}" style="display:inline-block;background:#1d4ed8;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;">Reset password</a></p>
          <p style="color:#64748b;font-size:13px;">This link expires in ${RESET_TOKEN_TTL_MINUTES} minutes and can be used once.
          If you did not request it, you can ignore this email; your password will not change.</p>
        </div>`,
      textContent: `We received a request to reset your SACRA password.\n\nOpen this link to choose a new password (valid for ${RESET_TOKEN_TTL_MINUTES} minutes, single use):\n${link}\n\nIf you did not request this, ignore this email.`
    });
  } catch (err) {
    // Do not leave a usable token behind if the email could not be delivered.
    await User.update({ resetPasswordToken: null, resetPasswordExpire: null }, { where: { id: user.id } });
    console.error(`[password-reset] email to ${maskEmail(user.email)} could not be sent (${err.constructor.name}: ${err.message}).`);
  }
};

// @desc    Request a password reset email
// @route   POST /api/auth/forgot-password
// @access  Public (rate limited)
exports.forgotPassword = async (req, res) => {
  const { email } = req.body || {};

  if (!isValidEmail(email)) {
    return res.status(400).json({ message: 'A valid email address is required' });
  }

  // Same response for existing and unknown accounts; the token is NEVER returned.
  res.json(GENERIC_RESET_RESPONSE);

  setImmediate(() => {
    processResetRequest(email).catch((err) => {
      console.error(`[password-reset] request processing failed (${err.constructor.name}).`);
    });
  });
};

// @desc    Reset password using token
// @route   POST /api/auth/reset-password
// @access  Public (rate limited)
exports.resetPassword = async (req, res) => {
  const { token, password } = req.body || {};
  const INVALID = { message: 'Invalid or expired password reset token' };

  if (typeof token !== 'string' || !/^[a-f0-9]{40,128}$/.test(token)) {
    return res.status(400).json(INVALID);
  }
  const passwordError = validatePassword(password);
  if (passwordError) {
    return res.status(400).json({ message: passwordError });
  }

  try {
    const tokenHash = sha256(token);
    const user = await User.findOne({
      where: { resetPasswordToken: tokenHash, resetPasswordExpire: { [Op.gt]: new Date() } }
    });
    if (!user) return res.status(400).json(INVALID);

    const hashed = await bcrypt.hash(password, BCRYPT_ROUNDS);
    // Atomic single use: only succeeds if the token is still the stored one.
    const [updated] = await User.update(
      { password: hashed, resetPasswordToken: null, resetPasswordExpire: null },
      { where: { id: user.id, resetPasswordToken: tokenHash } }
    );
    if (updated !== 1) return res.status(400).json(INVALID);

    res.json({ message: 'Password reset successful' });
  } catch (error) {
    console.error(`[password-reset] reset failed (${error.constructor.name}).`);
    res.status(500).json({ message: 'Password reset failed. Please try again.' });
  }
};

// @desc    Get current user profile
// @route   GET /api/auth/me
// @access  Private
exports.getProfile = async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    res.json(user);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update current user profile
// @route   PUT /api/auth/me
// @access  Private
exports.updateProfile = async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Explicit allow-list: role, membershipStatus and password can never be changed here.
    user.name = req.body.name || user.name;
    user.email = req.body.email || user.email;
    user.university = req.body.university !== undefined ? req.body.university : user.university;
    user.department = req.body.department !== undefined ? req.body.department : user.department;
    user.studyYear = req.body.studyYear !== undefined ? req.body.studyYear : user.studyYear;
    user.initials = req.body.initials || user.initials;
    user.avatarBg = req.body.avatarBg || user.avatarBg;

    await user.save();

    res.json(publicUser(user));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Change password while logged in
// @route   PUT /api/auth/change-password
// @access  Private
exports.changePassword = async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};

  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    return res.status(400).json({ message: 'Current password is required' });
  }
  const passwordError = validatePassword(newPassword);
  if (passwordError) {
    return res.status(400).json({ message: passwordError });
  }

  try {
    const user = await User.scope('withSecrets').findByPk(req.user.id);

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const isMatch = await bcrypt.compare(currentPassword, user.password);

    if (!isMatch) {
      return res.status(400).json({ message: 'Current password is incorrect' });
    }

    user.password = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await user.save();

    res.json({ message: 'Password updated successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Register a new (unprivileged) user
// @route   POST /api/auth/register
// @access  Public (rate limited)
exports.register = async (req, res) => {
  // ISS-001: only these fields are accepted; any client-supplied role or status is ignored.
  const { name, email, password, university, department, studyYear } = req.body || {};

  if (!isNonEmptyString(name)) return res.status(400).json({ message: 'Name is required' });
  if (!isValidEmail(email)) return res.status(400).json({ message: 'A valid email address is required' });
  const passwordError = validatePassword(password);
  if (passwordError) return res.status(400).json({ message: passwordError });

  try {
    const userExists = await User.findOne({ where: { email } });

    if (userExists) {
      return res.status(400).json({ message: 'User already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, BCRYPT_ROUNDS);

    const user = await User.create({
      name: name.trim(),
      email,
      password: hashedPassword,
      role: PUBLIC_DEFAULT_ROLE,             // always assigned by the server
      membershipStatus: PUBLIC_DEFAULT_STATUS, // staff must approve
      university,
      department,
      studyYear,
      avatarBg: ['#2563eb', '#10b981', '#7c3aed', '#f59e0b'][Math.floor(Math.random() * 4)]
    });

    res.status(201).json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        membershipStatus: user.membershipStatus,
        university: user.university,
        department: user.department,
        studyYear: user.studyYear,
        avatarBg: user.avatarBg
      },
      token: generateToken(user.id)
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

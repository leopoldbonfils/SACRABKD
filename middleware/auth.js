const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { getJwtSecret, JWT_ALGORITHM } = require('../config/security');

const protect = async (req, res, next) => {
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return res.status(401).json({ message: 'Not authorized, no token provided' });
  }

  try {
    // ISS-004: no hardcoded fallback secret; only the expected algorithm is accepted.
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: [JWT_ALGORITHM] });

    // Find the user and attach it to request (without password)
    const user = await User.findByPk(decoded.id);

    if (!user) {
      return res.status(401).json({ message: 'The user belonging to this token no longer exists' });
    }

    if (user.membershipStatus === 'banned') {
      return res.status(403).json({ message: 'Your account has been banned' });
    }

    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({ message: 'Not authorized, token failed' });
  }
};

const restrictTo = (...roles) => {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'You do not have permission to perform this action' });
    }
    next();
  };
};

module.exports = { protect, restrictTo };

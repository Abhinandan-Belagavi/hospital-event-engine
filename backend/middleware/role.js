function allowRoles(...roles) {
  return (req, res, next) => {
    if (!req.auth || req.auth.kind !== 'STAFF' || !req.auth.staff) {
      return res.status(401).json({ error: 'Staff sign-in required.' });
    }
    if (!roles.includes(req.auth.staff.role)) {
      return res.status(403).json({ error: 'You do not have permission to perform this action.' });
    }
    next();
  };
}

module.exports = allowRoles;
import jwt from "jsonwebtoken";

// Identity comes only from the verified token. req.body is client input, so both
// fields are always overwritten (or cleared); req.auth is what multer cannot replace.
const setIdentity = (req, id, type) => {
  req.body = req.body || {};
  req.auth = { id, type };
  req.body.id = id;
  req.body.type = type;
  if (type === undefined) delete req.body.type;
};

export const verifyToken = async (req, res, next) => {
  try {
    let token = req.header("Authorization");

    if (!token) {
      return res.status(403).send("Access Denied");
    }

    if (token.startsWith("Bearer ")) {
      token = token.slice(7, token.length).trimLeft();
    }

    const verified = jwt.verify(token, process.env.JWT_SECRET);
    const decoded = jwt.decode(token);

    setIdentity(req, decoded.id, decoded.type);
    next();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const verifyTokenWithContinue = async (req, res, next) => {
  try {
    let token = req.header("Authorization");

    if (!token) {
      throw new Error("No token passed");
    }

    if (token.startsWith("Bearer ")) {
      token = token.slice(7, token.length).trimLeft();
    }

    const verified = jwt.verify(token, process.env.JWT_SECRET);
    const decoded = jwt.decode(token);
    setIdentity(req, decoded.id, decoded.type);
    next();
  } catch (err) {
    setIdentity(req, null, undefined);
    next();
  }
};

import { v4 as uuidv4 } from "uuid";
import bcrypt from "bcrypt";
import ConsumerUser from "../models/ConsumerUser.js";
import UploaderUser from "../models/UploaderUser.js";
import ModeratorUser from "../models/ModeratorUser.js";
import jwt from "jsonwebtoken";

const getUserClass = (type) => {
  const isUploader = type === "uploader";
  const isModerator = type === "moderator";
  if (isUploader) {
    return UploaderUser;
  } else if (isModerator) {
    return ModeratorUser;
  }
  return ConsumerUser;
};
export const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    const { type } = req.params;

    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const UserClass = getUserClass(type);

    // As typed first (older accounts may be stored mixed-case), then as registration stores it.
    const user =
      (await UserClass.findOne({ email: email })) ||
      (await UserClass.findOne({ email: email.toLowerCase() }));

    if (!user) {
      return res
        .status(400)
        .json({ message: `${type}User ${email} does not exist` });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid credentials" });
    }

    const token = generateToken(user.user_id, type);

    const userObject = user.toObject();
    delete userObject.password;

    res.status(200).json({
      token: token,
      user: userObject,
      type: type,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
};

export const createNewUser = async (req, res) => {
  try {
    const userData = req.body;
    const { type } = req.params;

    // Moderators are created directly in the database, never through public sign-up.
    if (type === "moderator") {
      return res.status(403).json({ message: "Moderator accounts cannot be self-registered" });
    }

    const UserClass = getUserClass(type);

    const savedUser = await createUser(userData, UserClass, type === "uploader");
    const token = generateToken(savedUser.user_id, type);

    const userObject = savedUser.toObject();
    delete userObject.password;

    res.status(200).json({
      user: userObject,
      type,
      token,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
};

const createUser = async (userData, UserClass, isUploader = false) => {
  const userId = uuidv4();
  const salt = await bcrypt.genSalt();
  const passwordHash = await bcrypt.hash(userData.password, salt);
  const userObj = {
    user_id: userId,
    email: userData.email.toLowerCase(),
    firstName: userData.firstName,
    lastName: userData.lastName,
    password: passwordHash,
  };

  if (isUploader) {
    userObj.description = userData.description;
  }

  const newUser = new UserClass(userObj);
  return newUser.save();
};

const generateToken = (userId, type) =>
  jwt.sign({ id: userId, type: type }, process.env.JWT_SECRET);

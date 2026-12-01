import mongoose from "mongoose";

const connectDB = async () => {
  try {
    const uri = process.env.MONGO_URI_LIVE || process.env.MONGO_URI_LOCAL;
    await mongoose.connect(uri);
    console.log("MongoDB Connected Successfully");
  } catch (error) {
    console.error("MongoDB Connection Error:", error.message);
    // Do not call process.exit(1) to avoid killing the process during offline development/testing
  }
};

export default connectDB;

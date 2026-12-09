import mongoose from 'mongoose';

export const isProductionEnvironment = () =>
  process.env.NODE_ENV === 'production' ||
  process.env.RENDER === 'true' ||
  Boolean(process.env.RENDER_SERVICE_ID);

export const connectDB = async () => {
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    console.error('CRITICAL: MONGODB_URI is not defined in environment variables.');
    if (isProductionEnvironment()) {
      console.error('[DB_CRITICAL] Production MongoDB unavailable — mutating requests will return 503.');
    } else {
      console.warn('Set MONGODB_URI in backend/.env before running database operations.');
    }
    return false;
  }

  if (mongoose.connection.readyState === 1) {
    return true;
  }

  try {
    const conn = await mongoose.connect(uri, {
      autoIndex: !isProductionEnvironment(),
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    });
    console.log(`MongoDB connected: ${conn.connection.host}/${conn.connection.name}`);
    return true;
  } catch (error) {
    console.error(`MongoDB connection error: ${error.message}`);
    if (isProductionEnvironment()) {
      console.error('[DB_CRITICAL] Production MongoDB unavailable — mutating requests will return 503.');
    } else {
      console.warn('The backend server is running, but database features require a valid MongoDB connection.');
    }
    return false;
  }
};

mongoose.connection.on('disconnected', () => {
  console.log('MongoDB connection disconnected.');
});

mongoose.connection.on('reconnected', () => {
  console.log('MongoDB reconnected.');
});

const mongoose = require('mongoose');
const { loadEnvConfig } = require('../config/env');
loadEnvConfig();

// Set strictQuery before connection
mongoose.set('strictQuery', false);

// MongoDB connection - Configuration from environment variables
const isProd = process.env.NODE_ENV === 'production';

const MONGODB_CONFIG = isProd ? {
    url: process.env.MONGODB_URL,
    options: {
        useNewUrlParser: true,
        useUnifiedTopology: true,
        // Smaller pool + shorter selection = fail fast to board cache instead of hanging Azure
        maxPoolSize: Number(process.env.MONGO_MAX_POOL || 12),
        minPoolSize: Number(process.env.MONGO_MIN_POOL || 1),
        maxIdleTimeMS: 30000,
        serverSelectionTimeoutMS: Number(process.env.MONGO_SERVER_SELECTION_MS || 6000),
        socketTimeoutMS: Number(process.env.MONGO_SOCKET_TIMEOUT_MS || 30000),
        connectTimeoutMS: Number(process.env.MONGO_CONNECT_TIMEOUT_MS || 10000),
        heartbeatFrequencyMS: 15000,
        retryWrites: true,
        // Prefer board/RAM paths when Atlas is slow (M0 / remote drive latency)
    }
} : {
    url: process.env.MONGODB_URL || 'mongodb://localhost:27017/soccer',
    options: {
        useNewUrlParser: true,
        useUnifiedTopology: true,
        maxPoolSize: 10,
        minPoolSize: 1,
        serverSelectionTimeoutMS: 8000,
        socketTimeoutMS: 30000,
        connectTimeoutMS: 10000,
    }
};

console.log(`🔌 Connecting to MongoDB (${isProd ? 'Production' : 'Development'})...`);

const connectWithRetry = () => {
    mongoose.connect(MONGODB_CONFIG.url, MONGODB_CONFIG.options)
    .then(() => {
        console.log("✅ Successful connection with MongoDB");
    }).catch((err) => {
        console.warn('⚠️ Warning: MongoDB connection attempt failed:', err.message);
        if (isProd && process.env.STRICT_DB === 'true') {
            console.error('❌ Exiting due to strict DB requirement in production.');
            process.exit(1);
        } else if (process.env.NODE_ENV === 'test') {
            return;
        } else {
            console.log('🔄 Will retry MongoDB connection in 5 seconds...');
            const retryTimer = setTimeout(connectWithRetry, 5000);
            if (retryTimer && typeof retryTimer.unref === 'function') {
                retryTimer.unref();
            }
        }
    });
};

connectWithRetry();

mongoose.Promise = global.Promise;

module.exports = mongoose;

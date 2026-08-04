import express from 'express';
import env from './config/env';
import fileRouter from './routes/file.routes';
import logger from './config/logger';
import { metrics } from './config/metrics';
import { initS3 } from './repository/s3.repository';
import db from './db/knex';

const app = express();
app.get('/healthcheck', (_req, res) => { res.status(200).send('OK'); });

const port = env.port;

app.use(express.json());
app.use('/files', fileRouter);
app.get('/metrics', async (req, res) => {
    res.set('Content-Type', metrics.register.contentType);
    res.send(await metrics.register.metrics());
});

const MAX_RETRIES = 10;
const RETRY_DELAY_MS = 3000;

const startServer = async () => {
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            await db.raw('SELECT 1');
            await db.migrate.latest();
            logger.info('Database connected & migrations applied');

            await initS3();
            app.listen(port, () => {
                logger.info(`File service is running on port ${port}`);
            });
            return;
        } catch (error: any) {
            logger.warn(`Startup attempt ${attempt}/${MAX_RETRIES} failed`, { error: error.message });
            if (attempt === MAX_RETRIES) {
                logger.error('Failed to start file service:', error);
                process.exit(1);
            }
            await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
        }
    }
};

startServer();
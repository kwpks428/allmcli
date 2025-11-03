require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');
const { parseGameData } = require('./utils.js');
const {
    flow_analyzeResult,
    flow_predictLayout
} = require('./genkit.js');

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json());

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

async function initializeDatabase() {
    let client;
    try {
        client = await pool.connect();
        await client.query(`
            CREATE TABLE IF NOT EXISTS games (
                id SERIAL PRIMARY KEY,
                hash VARCHAR(66) UNIQUE NOT NULL,
                total_tiles INTEGER[] NOT NULL,
                death_tiles INTEGER[] NOT NULL,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS predictions (
                id SERIAL PRIMARY KEY,
                flow_trace_id VARCHAR(255) UNIQUE NOT NULL,
                prediction_data TEXT NOT NULL,
                game_hash VARCHAR(66) UNIQUE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await client.query(`
            ALTER TABLE games
            ADD COLUMN IF NOT EXISTS uploaded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        `);
        await client.query(`
            ALTER TABLE games
            ADD COLUMN IF NOT EXISTS uploader TEXT
        `);
        await client.query(`
            ALTER TABLE games
            ADD COLUMN IF NOT EXISTS checksum TEXT
        `);
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_games_uploaded_at ON games (uploaded_at DESC)
        `);
        console.log('資料庫表格已確認或建立成功！');
    } catch (err) {
        console.error('初始化資料庫時發生錯誤:', err);
    } finally {
        if (client) {
            client.release();
        }
    }
}

app.get('/games', async (req, res) => {
    try {
        const filter = req.query.filter;
        let query = 'SELECT hash, total_tiles, death_tiles, uploaded_at, uploader, checksum FROM games';
        if (filter === '24-hours') {
            query += " WHERE created_at >= NOW() - INTERVAL '24 hours'";
        }
        query += ' ORDER BY id ASC';
        const result = await pool.query(query);
        const formattedGames = result.rows.map(row => ({
            hash: row.hash,
            totalTiles: row.total_tiles,
            deathTiles: row.death_tiles,
            uploadedAt: row.uploaded_at,
            uploader: row.uploader,
            checksum: row.checksum
        }));
        res.json(formattedGames);
    } catch (err) {
        res.status(500).json({ error: '無法從資料庫獲取數據。' });
    }
});

app.post('/api/predict-layout', async (req, res) => {
    try {
        const { layout = '' } = req.body;
        console.log(`Received request to generate prediction with layout.`);
        const flowResult = await flow_predictLayout.run({ layout });
        try {
            await pool.query(
                'INSERT INTO predictions (flow_trace_id, prediction_data) VALUES ($1, $2)',
                [flowResult.telemetry.traceId, flowResult.result]
            );
            console.log(`成功儲存新的預測，追蹤 ID: ${flowResult.telemetry.traceId}`);
        } catch (saveErr) {
            console.error('儲存預測時發生錯誤:', saveErr);
        }
        res.json(flowResult);
    } catch (err) {
        console.error('Error generating prediction:', err);
        res.status(500).json({ error: '生成預測時發生錯誤。' });
    }
});

app.post('/api/analyze-result', async (req, res) => {
    const { result: resultText, uploader: uploaderRaw } = req.body;
    try {
        const parsed = parseGameData(resultText);
        const { hash, totalTiles, deathTiles } = parsed;
        const checksum = crypto.createHash('sha256').update(resultText).digest('hex');
        const uploader = typeof uploaderRaw === 'string' && uploaderRaw.trim().length > 0 ? uploaderRaw.trim() : null;
        const check = await pool.query('SELECT id FROM games WHERE hash = $1', [hash]);
        if (check.rows.length > 0) {
            console.log(`遊戲 ${hash} 已存在，僅執行覆盤分析。`);
        } else {
            await pool.query(
                'INSERT INTO games (hash, total_tiles, death_tiles, checksum, uploader) VALUES ($1, $2, $3, $4, $5)',
                [hash, totalTiles, deathTiles, checksum, uploader]
            );
            console.log(`成功新增遊戲 ${hash} 到資料庫。`);
        }

        console.log(`Starting analysis for game ${hash}...`);
        const flowResult = await flow_analyzeResult.run({ resultText });

        try {
            await pool.query(`
                UPDATE predictions SET game_hash = $1
                WHERE id = (SELECT id FROM predictions WHERE game_hash IS NULL ORDER BY created_at DESC LIMIT 1);
            `, [hash]);
            console.log(`成功將遊戲 ${hash} 關聯到最新的預測。`);
        } catch (linkErr) {
            console.error('關聯預測與遊戲結果時發生錯誤:', linkErr);
        }

        res.json(flowResult);
    } catch (err) {
        console.error('Error analyzing result:', err);
        res.status(500).json({ error: err.message || '覆盤分析時發生錯誤。' });
    }
});

app.listen(PORT, () => {
    console.log(`伺服器正在 http://localhost:${PORT} 上運行`);
    initializeDatabase();
});

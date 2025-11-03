require('dotenv').config();
const { genkit, z } = require('genkit');
const { googleAI } = require('@genkit-ai/google-genai');
const { Pool } = require('pg');
const { parseGameData } = require('./utils');

const ROW_LIMIT = 25;
const MAX_POSITIONS = 7;

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

const ai = genkit({
    plugins: [googleAI()],
    model: googleAI.model('gemini-2.5-pro', {
        temperature: 0.4
    })
});

function parseNumberSequence(text) {
    return (text || '')
        .split(/[^0-9]+/)
        .filter(Boolean)
        .map(value => Number(value))
        .filter(value => Number.isInteger(value));
}

function parseLayout(layoutText) {
    const numbers = parseNumberSequence(layoutText).slice(0, ROW_LIMIT);
    if (numbers.length === 0) {
        throw new Error('無法解析格數分佈，請提供逗號或空白分隔的數字。');
    }
    return numbers;
}

async function fetchGames() {
    const { rows } = await pool.query('SELECT total_tiles, death_tiles FROM games ORDER BY id ASC');
    return rows;
}

async function fetchLatestPrediction() {
    const { rows } = await pool.query(`
        SELECT prediction_data
        FROM predictions
        ORDER BY created_at DESC
        LIMIT 1
    `);
    return rows[0]?.prediction_data || null;
}

function accumulateRowStats(games) {
    const stats = Array.from({ length: ROW_LIMIT }, () => ({
        counts: new Map(),
        availability: new Map()
    }));

    games.forEach(game => {
        const totals = Array.isArray(game.total_tiles) ? game.total_tiles : [];
        const deaths = Array.isArray(game.death_tiles) ? game.death_tiles : [];
        const rowCount = Math.min(totals.length, deaths.length, ROW_LIMIT);
        for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
            const total = totals[rowIndex];
            const death = deaths[rowIndex];
            if (!Number.isInteger(total) || !Number.isInteger(death) || death <= 0) {
                continue;
            }
            const limit = Math.min(total, MAX_POSITIONS);
            for (let pos = 1; pos <= limit; pos++) {
                stats[rowIndex].availability.set(
                    pos,
                    (stats[rowIndex].availability.get(pos) || 0) + 1
                );
            }
            stats[rowIndex].counts.set(
                death,
                (stats[rowIndex].counts.get(death) || 0) + 1
            );
        }
    });

    return stats;
}

function formatRowStats(stats, gamesCount) {
    const lines = [];
    stats.forEach((stat, index) => {
        const parts = [];
        for (let pos = 1; pos <= MAX_POSITIONS; pos++) {
            const available = stat.availability.get(pos) || 0;
            if (available === 0) {
                continue;
            }
            const count = stat.counts.get(pos) || 0;
            const percentage = available > 0 ? (count / available) * 100 : 0;
            parts.push(`Pos${pos}: ${percentage.toFixed(1)}% (${count}/${available})`);
        }
        if (parts.length > 0) {
            lines.push(`Row ${index + 1}: ${parts.join(', ')}`);
        }
    });

    if (lines.length === 0) {
        return '目前沒有歷史統計數據。';
    }

    return `基於 ${gamesCount} 局遊戲的死亡格位置統計：\n---\n${lines.join('\n')}`;
}

function formatLayoutSummary(layoutRows) {
    const compact = layoutRows.join(',');
    const perRow = layoutRows
        .map((value, index) => `Row ${index + 1}: ${value} 格`)
        .join('\n');
    return { compact, perRow };
}

function formatGameRows(totalTiles, deathTiles) {
    return totalTiles
        .map((total, index) => {
            const death = deathTiles[index];
            return `Row ${index + 1}: 總格 ${total} → 死亡格 Pos${death}`;
        })
        .join('\n');
}

const flow_predictLayout = ai.defineFlow(
    {
        name: 'predictLayoutFlow',
        inputSchema: z.object({
            layout: z.string().min(1, '請提供格數分佈。')
        }),
        outputSchema: z.object({
            result: z.string()
        })
    },
    async ({ layout }) => {
        const layoutRows = parseLayout(layout);
        const games = await fetchGames();
        const historyText = formatRowStats(accumulateRowStats(games), games.length);
        const layoutSummary = formatLayoutSummary(layoutRows);

        const promptSections = [
            '你是一個專業的遊戲策略分析師。基於以下歷史數據，為這一局遊戲預測每一行的最佳選擇，特別聚焦於第 1-7 行的生存策略。',
            '## Part 1: 歷史統計數據',
            historyText,
            '## Part 2: 本局遊戲格數分佈',
            '這是你正在預測的這一局遊戲，每一行實際的格數分佈。請在分析中嚴格遵守這個限制，並優先給出前 7 行的精細建議。',
            '---',
            layoutSummary.compact,
            layoutSummary.perRow,
            '---',
            '請為每一行 (Row 1 到 Row 25) 提供最佳選擇建議，格式為：\nRow X: 建議選擇 PosY (理由)\n\n重點要求：\n- 先詳細分析第 1-7 行，給出具體理由與備選方案。\n- 後續行數可簡要提示高風險位置。\n- 分析請以繁體中文輸出。'
        ];

        const { text } = await ai.generate({
            model: googleAI.model('gemini-2.5-pro', { temperature: 0.4 }),
            prompt: promptSections.join('\n\n')
        });

        return {
            result: (text || '未取得預測結果。').trim()
        };
    }
);

const flow_analyzeResult = ai.defineFlow(
    {
        name: 'analyzeResultFlow',
        inputSchema: z.object({
            resultText: z.string().min(1, '請貼上完整的遊戲結果。')
        }),
        outputSchema: z.object({
            result: z.string()
        })
    },
    async ({ resultText }) => {
        const parsed = parseGameData(resultText);
        const games = await fetchGames();
        const historyText = formatRowStats(accumulateRowStats(games), games.length);
        const latestPrediction = await fetchLatestPrediction();

        const gameSummary = [
            `Game Hash: ${parsed.hash}`,
            `總行數: ${parsed.totalTiles.length}`,
            `總格數列表: ${parsed.totalTiles.join(', ')}`,
            `死亡格列表: ${parsed.deathTiles.join(', ')}`,
            '',
            formatGameRows(parsed.totalTiles, parsed.deathTiles)
        ].join('\n');

        const promptSections = [
            '作為一名頂尖的遊戲策略分析師，你的任務是覆盤最新一局遊戲中 AI 預測與真實結果之間的差距，總結前 7 行的策略啟示。',
            '## 歷史統計數據（提供背景基線）',
            historyText,
            '## 本局遊戲資訊',
            gameSummary,
            latestPrediction
                ? '## 最近一次 AI 預測報告\n---\n' + latestPrediction
                : '## 最近一次 AI 預測報告\n---\n無可用的預測紀錄。',
            '請輸出一份繁體中文覆盤報告，必須包含：\n1. 標題：「AI 預測覆盤分析報告 (前 7 行核心區)」。\n2. 前 7 行的逐行覆盤：指出預測是否命中、偏差原因、未來調整策略。\n3. 整體亮點與失誤總結：萃取成功案例與需要改善的模式。\n4. 後續行數 (第 8-25 行) 的簡短提醒。\n5. 建議下一步策略：如何調整預測或下注策略。\n\n若資料不足，也請明確說明限制。'
        ];

        const { text } = await ai.generate({
            model: googleAI.model('gemini-2.5-pro', { temperature: 0.3 }),
            prompt: promptSections.join('\n\n')
        });

        return {
            result: (text || '未取得覆盤結果。').trim()
        };
    }
);

module.exports = {
    flow_predictLayout,
    flow_analyzeResult
};

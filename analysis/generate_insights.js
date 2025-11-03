#!/usr/bin/env node
/**
 * Generates aggregated gameplay insights for early-row decision support.
 * Usage: DATABASE_URL=... node analysis/generate_insights.js
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const ROW_LIMIT = 10;
const MAX_POSITIONS = 7;

function assertEnv() {
    if (!process.env.DATABASE_URL) {
        throw new Error('DATABASE_URL is required to generate insights.');
    }
}

function createPool() {
    return new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: {
            rejectUnauthorized: false
        }
    });
}

function initRowStats() {
    return Array(ROW_LIMIT).fill(null).map(() => ({
        counts: {},
        available: {}
    }));
}

async function fetchGames(pool) {
    const result = await pool.query('SELECT total_tiles, death_tiles FROM games ORDER BY id ASC');
    return result.rows;
}

function accumulateRowStats(games) {
    const statsByRow = initRowStats();
    games.forEach(game => {
        const totals = game.total_tiles || [];
        const deaths = game.death_tiles || [];
        for (let i = 0; i < ROW_LIMIT && i < totals.length && i < deaths.length; i++) {
            const total = totals[i];
            const death = deaths[i];
            if (!Number.isInteger(total) || !Number.isInteger(death)) {
                continue;
            }
            statsByRow[i].counts[death] = (statsByRow[i].counts[death] || 0) + 1;
            for (let pos = 1; pos <= total && pos <= MAX_POSITIONS; pos++) {
                statsByRow[i].available[pos] = (statsByRow[i].available[pos] || 0) + 1;
            }
        }
    });
    return statsByRow;
}

function buildRowHotspots(statsByRow) {
    const hotspots = [];
    statsByRow.forEach((stat, index) => {
        Object.entries(stat.counts).forEach(([positionStr, count]) => {
            const position = Number(positionStr);
            const total = stat.available[position] || 0;
            if (total === 0 || count < 3) {
                return;
            }
            const probability = count / total;
            hotspots.push({
                row: index + 1,
                position,
                probability,
                support: {
                    count,
                    total
                }
            });
        });
    });
    return hotspots
        .sort((a, b) => b.probability - a.probability)
        .slice(0, 15)
        .map(entry => ({
            ...entry,
            probability: Number(entry.probability.toFixed(4))
        }));
}

function buildRowTileCombos(games) {
    const totals = {};
    const counts = {};
    games.forEach(game => {
        const totalTiles = game.total_tiles || [];
        const deathTiles = game.death_tiles || [];
        for (let i = 0; i < ROW_LIMIT && i < totalTiles.length && i < deathTiles.length; i++) {
            const tiles = totalTiles[i];
            const death = deathTiles[i];
            if (!Number.isInteger(tiles) || !Number.isInteger(death)) {
                continue;
            }
            const totalKey = `${i}|${tiles}`;
            const countKey = `${i}|${tiles}|${death}`;
            totals[totalKey] = (totals[totalKey] || 0) + 1;
            counts[countKey] = (counts[countKey] || 0) + 1;
        }
    });

    const combos = Object.entries(counts)
        .map(([key, count]) => {
            const [rowIndex, tiles, position] = key.split('|').map(Number);
            const total = totals[`${rowIndex}|${tiles}`] || 0;
            if (total < 5) {
                return null;
            }
            const probability = count / total;
            return {
                row: rowIndex + 1,
                tiles,
                position,
                probability,
                support: {
                    count,
                    total
                }
            };
        })
        .filter(Boolean)
        .sort((a, b) => b.probability - a.probability)
        .slice(0, 15)
        .map(entry => ({
            ...entry,
            probability: Number(entry.probability.toFixed(4))
        }));

    return combos;
}

function buildTransitionMatrix(games) {
    const transitionCounts = {};
    const totals = {};
    games.forEach(game => {
        const deaths = game.death_tiles || [];
        for (let i = 0; i < ROW_LIMIT - 1 && i + 1 < deaths.length; i++) {
            const current = deaths[i];
            const next = deaths[i + 1];
            if (!Number.isInteger(current) || !Number.isInteger(next)) {
                continue;
            }
            transitionCounts[current] = transitionCounts[current] || {};
            transitionCounts[current][next] = (transitionCounts[current][next] || 0) + 1;
            totals[current] = (totals[current] || 0) + 1;
        }
    });

    const matrix = {};
    Object.entries(transitionCounts).forEach(([fromPos, toMap]) => {
        const total = totals[fromPos] || 0;
        if (total === 0) {
            return;
        }
        matrix[`pos${fromPos}`] = {
            total,
            next: Object.entries(toMap)
                .sort((a, b) => b[1] - a[1])
                .map(([toPos, count]) => ({
                    position: Number(toPos),
                    count,
                    probability: Number((count / total).toFixed(4))
                }))
        };
    });

    return matrix;
}

async function generate() {
    assertEnv();
    const pool = createPool();
    try {
        const games = await fetchGames(pool);
        if (games.length === 0) {
            throw new Error('No gameplay data found. Run an upload before generating insights.');
        }

        const statsByRow = accumulateRowStats(games);
        const insights = {
            generatedAt: new Date().toISOString(),
            samples: {
                games: games.length,
                rowsAnalyzed: Math.min(ROW_LIMIT, games[0]?.death_tiles?.length || ROW_LIMIT) * games.length
            },
            rowHotspots: buildRowHotspots(statsByRow),
            rowTileCombos: buildRowTileCombos(games),
            transitions: buildTransitionMatrix(games)
        };

        const outputPath = path.join(__dirname, 'latest_insights.json');
        fs.writeFileSync(outputPath, JSON.stringify(insights, null, 2));
        console.log(`Insights written to ${outputPath}`);
    } finally {
        await pool.end();
    }
}

generate().catch(err => {
    console.error('Failed to generate insights:', err.message);
    process.exit(1);
});

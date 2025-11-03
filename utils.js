const crypto = require('crypto');

const MAX_ROWS = 25;
const MAX_POSITIONS = 7;

function normalizeText(text) {
    return (text || '').replace(/\r\n/g, '\n');
}

function extractHash(text) {
    const match = text.match(/0x[a-f0-9]{64}/i);
    return match ? match[0].toLowerCase() : null;
}

function parseNumberSequence(line) {
    return line
        .split(/[^0-9]+/)
        .filter(Boolean)
        .map(num => Number(num))
        .filter(num => Number.isInteger(num));
}

function extractTotals(lines) {
    let candidate = null;
    const headerIndex = lines.findIndex(line => /row\s*tiles\s*count/i.test(line));
    if (headerIndex !== -1) {
        for (let i = headerIndex + 1; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (!trimmed) {
                continue;
            }
            if (/[\d]/.test(trimmed)) {
                candidate = trimmed;
                break;
            }
        }
    }

    if (!candidate) {
        candidate = lines.find(line => /(\d+\s*[,\s]){3,}\d+/.test(line));
    }

    if (!candidate) {
        throw new Error('無法解析總格數資料，請確認輸入內容是否正確。');
    }

    const totals = parseNumberSequence(candidate).slice(0, MAX_ROWS);
    if (totals.length === 0) {
        throw new Error('無法解析總格數資料，請確認輸入內容是否正確。');
    }
    return totals;
}

function extractDeaths(text) {
    const matches = Array.from(text.matchAll(/Death[:：]\s*(\d+)/gi));
    const deaths = matches.map(match => Number(match[1])).filter(num => Number.isInteger(num));
    if (deaths.length === 0) {
        throw new Error('無法解析死亡格資料，請確認輸入內容是否正確。');
    }
    return deaths.slice(0, MAX_ROWS);
}

function validateRows(totals, deaths) {
    const length = Math.min(totals.length, deaths.length);
    if (length === 0) {
        throw new Error('解析結果為空，請確認輸入內容。');
    }
    const trimmedTotals = totals.slice(0, length);
    const trimmedDeaths = deaths.slice(0, length);

    trimmedTotals.forEach((total, index) => {
        if (!Number.isInteger(total) || total <= 0) {
            throw new Error(`第 ${index + 1} 行的總格數無效。`);
        }
        const death = trimmedDeaths[index];
        if (!Number.isInteger(death) || death <= 0) {
            throw new Error(`第 ${index + 1} 行的死亡格位置無效。`);
        }
        if (death > total) {
            throw new Error(`第 ${index + 1} 行的死亡格位置 (${death}) 超過總格數 (${total})。`);
        }
        if (death > MAX_POSITIONS) {
            throw new Error(`第 ${index + 1} 行的死亡格位置超過支援的最大位置 (${MAX_POSITIONS})。`);
        }
    });

    return { totals: trimmedTotals, deaths: trimmedDeaths };
}

function computeFallbackHash(totals, deaths) {
    const data = `${totals.join(',')}|${deaths.join(',')}`;
    return `0x${crypto.createHash('sha256').update(data).digest('hex')}`;
}

function parseGameData(resultText) {
    const normalized = normalizeText(resultText);
    if (!normalized.trim()) {
        throw new Error('輸入內容為空，請貼上完整的遊戲結果。');
    }

    const lines = normalized.split('\n').map(line => line.trim()).filter(Boolean);
    const totals = extractTotals(lines);
    const deaths = extractDeaths(normalized);
    const { totals: totalTiles, deaths: deathTiles } = validateRows(totals, deaths);
    const hash = extractHash(normalized) || computeFallbackHash(totalTiles, deathTiles);

    return {
        hash,
        totalTiles,
        deathTiles
    };
}

module.exports = {
    parseGameData
};

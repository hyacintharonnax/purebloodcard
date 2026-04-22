const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// 提供前端静态文件
app.use(express.static(path.join(__dirname, 'public')));

// 全局匹配队列和活跃房间
let waitingPlayers = [];
let activeRooms = {};
let roomIdCounter = 1;

// 藏品基础分数池
const BASE_LOOT_VALUES = [
    15, 14, 12, 11, 10, 9, 8, 8, 
    7, 7, 6, 6, 5, 5, 4, 4, 
    3, 3, 2, 1
];
const COLORS = ['red', 'yellow', 'blue'];

// 创建新房间并初始化游戏
function createGameRoom(players) {
    const roomId = `room_${roomIdCounter++}`;
    const room = {
        id: roomId,
        players: players, // array of { socket, id, name, score, hand, played, collected }
        round: 1,
        lootDeck: [...BASE_LOOT_VALUES].sort(() => Math.random() - 0.5),
        currentLoot: [],
        pickQueue: [],
        currentPickerIndex: 0,
        phase: 'WAITING_FOR_CARDS', // WAITING_FOR_CARDS, PICKING, GAME_OVER
        logs: []
    };

    // 初始化玩家数据
    room.players.forEach((p, index) => {
        p.roomId = roomId;
        p.playerIndex = index;
        p.name = `巫师 ${index + 1}`;
        p.score = 0;
        p.hand = [1, 2, 3, 4, 5, 6];
        p.played = null;
        p.collected = [];
        p.socket.join(roomId);
    });

    activeRooms[roomId] = room;
    broadcastLog(room, "🌙 满4人，纯血晚宴正式开始！", "#d4af37");
    startRound(room);
}

function startRound(room) {
    room.phase = 'WAITING_FOR_CARDS';
    room.players.forEach(p => p.played = null);
    room.pickQueue = [];
    room.currentPickerIndex = 0;
    
    // 抽4张藏品
    let roundValues = [];
    for(let i=0; i<4; i++){
        roundValues.push(room.lootDeck.length > 0 ? room.lootDeck.pop() : 1);
    }
    roundValues.sort((a, b) => b - a);

    // 确保包含红黄蓝
    let roundColors = ['red', 'yellow', 'blue'];
    roundColors.push(COLORS[Math.floor(Math.random() * 3)]);
    roundColors.sort(() => Math.random() - 0.5);

    room.currentLoot = roundValues.map((val, idx) => ({ value: val, color: roundColors[idx] }));
    
    broadcastLog(room, `\n--- 第 ${room.round} 轮开始 ---`, "#d4af37");
    broadcastLog(room, "🔮 请暗扣一张魔力牌...", "#888");
    syncRoomState(room);
}

// 广播日志
function broadcastLog(room, msg, color="#bfa671") {
    io.to(room.id).emit('log', { msg, color });
}

// 同步房间状态给所有玩家 (剥离 socket 对象)
function syncRoomState(room) {
    const state = {
        round: room.round,
        currentLoot: room.currentLoot,
        phase: room.phase,
        currentPickerIndex: room.currentPickerIndex,
        pickQueue: room.pickQueue.map(p => p.playerIndex), // 只传 index
        players: room.players.map(p => ({
            playerIndex: p.playerIndex,
            name: p.name,
            score: p.score,
            handCount: p.hand.length, // 不暴露别人手牌内容
            played: room.phase === 'WAITING_FOR_CARDS' ? (p.played ? 'HIDDEN' : null) : p.played, // 没结算前隐藏
            collected: p.collected
        }))
    };

    // 给每个玩家发送状态，并附带他们自己的私密手牌
    room.players.forEach(p => {
        p.socket.emit('gameState', {
            ...state,
            myIndex: p.playerIndex,
            myHand: p.hand,
            myPlayed: p.played
        });
    });
}

// 结算回合出牌
function resolveRound(room) {
    room.phase = 'RESOLVING';
    syncRoomState(room); // 翻开所有人的牌

    setTimeout(() => {
        let plays = room.players.map(p => ({ index: p.playerIndex, val: p.played }));
        let counts = {};
        plays.forEach(p => { counts[p.val] = (counts[p.val] || 0) + 1; });

        let uniques = plays.filter(p => counts[p.val] === 1).sort((a, b) => b.val - a.val);

        if (uniques.length === 0) {
            broadcastLog(room, "💥 魔力全面失控！本轮流局，藏品与魔力化为灰烬！", "#dc3545");
            setTimeout(() => finishRound(room), 3000);
            return;
        }

        let highestUniqueIndex = uniques[0].index;
        let tiedPlays = plays.filter(p => counts[p.val] > 1);
        let tiedGroups = {};
        
        tiedPlays.forEach(p => {
            if (!tiedGroups[p.val]) tiedGroups[p.val] = [];
            tiedGroups[p.val].push(p);
        });

        let sortedTiedQueue = [];
        let sortedTiedValues = Object.keys(tiedGroups).map(Number).sort((a, b) => b - a);

        sortedTiedValues.forEach(val => {
            let group = tiedGroups[val];
            group.sort((a, b) => {
                let distA = (a.index - highestUniqueIndex + 4) % 4;
                let distB = (b.index - highestUniqueIndex + 4) % 4;
                return distA - distB;
            });
            sortedTiedQueue.push(...group);
        });

        room.pickQueue = [...uniques, ...sortedTiedQueue];
        
        let pickNames = room.pickQueue.map(p => room.players[p.index].name).join(" ➔ ");
        broadcastLog(room, `✔️ 挑选顺位: ${pickNames}`, "#28a745");

        room.phase = 'PICKING';
        room.currentPickerIndex = 0;
        syncRoomState(room);
        processNextPick(room);

    }, 2000);
}

function processNextPick(room) {
    if (room.currentPickerIndex >= room.pickQueue.length || room.currentLoot.every(x => x === null)) {
        setTimeout(() => finishRound(room), 1000);
        return;
    }
    let pIndex = room.pickQueue[room.currentPickerIndex].index;
    let playerName = room.players[pIndex].name;
    broadcastLog(room, `👉 现在由 ${playerName} 挑选藏品...`, "#d4af37");
    syncRoomState(room);
}

function finishRound(room) {
    // 扣除手牌
    room.players.forEach(p => {
        p.hand = p.hand.filter(v => v !== p.played);
        p.played = null;
    });

    if (room.round >= 5) {
        endGame(room);
    } else {
        room.round++;
        startRound(room);
    }
}

function endGame(room) {
    room.phase = 'GAME_OVER';
    
    // 计算套装加分
    room.players.forEach(p => {
        let colorCounts = { red: 0, yellow: 0, blue: 0 };
        p.collected.forEach(item => { colorCounts[item.color]++; });
        
        p.bonusScore = 0;
        ['red', 'yellow', 'blue'].forEach(c => {
            if (colorCounts[c] >= 5) p.bonusScore += 20;
            else if (colorCounts[c] === 4) p.bonusScore += 10;
            else if (colorCounts[c] === 3) p.bonusScore += 5;
        });
        p.finalScore = p.score + p.bonusScore;
    });

    let sorted = [...room.players].sort((a, b) => b.finalScore - a.finalScore);
    let winner = sorted[0];

    broadcastLog(room, `\n🏆 游戏结束！${winner.name} 赢得了最高威望！`, "#28a745");
    sorted.forEach((p, i) => {
        let bonusText = p.bonusScore > 0 ? ` (+${p.bonusScore} 套装加成)` : '';
        broadcastLog(room, `${i+1}. ${p.name}: ${p.finalScore}分 [基础:${p.score}]${bonusText}`, "#e8e2d2");
    });

    syncRoomState(room);
}


// Socket.io 连接处理
io.on('connection', (socket) => {
    console.log('玩家连接:', socket.id);

    // 加入匹配
    waitingPlayers.push({ socket: socket });
    socket.emit('log', { msg: `正在匹配中... 当前队列: ${waitingPlayers.length}/4`, color: '#888' });
    console.log(`队列人数: ${waitingPlayers.length}`);

    // 满4人开局
    if (waitingPlayers.length >= 4) {
        const matchedPlayers = waitingPlayers.splice(0, 4);
        createGameRoom(matchedPlayers);
    }

    // 玩家出牌
    socket.on('playCard', (val) => {
        let p = findSocketPlayer(socket);
        if (!p || p.room.phase !== 'WAITING_FOR_CARDS' || p.player.played !== null) return;
        if (!p.player.hand.includes(val)) return;

        p.player.played = val;
        broadcastLog(p.room, `✔️ ${p.player.name} 已施咒。`, "#888");
        syncRoomState(p.room);

        // 检查是否4人都出牌了
        if (p.room.players.every(player => player.played !== null)) {
            resolveRound(p.room);
        }
    });

    // 玩家挑选藏品
    socket.on('pickLoot', (lootIndex) => {
        let p = findSocketPlayer(socket);
        if (!p || p.room.phase !== 'PICKING') return;
        
        let currentPickerIndexNum = p.room.pickQueue[p.room.currentPickerIndex].index;
        if (p.player.playerIndex !== currentPickerIndexNum) return; // 还没轮到你
        
        let item = p.room.currentLoot[lootIndex];
        if (!item) return;

        // 执行挑选
        p.player.score += item.value;
        p.player.collected.push(item);
        p.room.currentLoot[lootIndex] = null;

        const COLOR_NAMES = { 'red': '猩红', 'yellow': '辉黄', 'blue': '幽蓝' };
        broadcastLog(p.room, `🎴 ${p.player.name} 收取了价值 ${item.value} 的 [${COLOR_NAMES[item.color]}] 纯色牌`, "#d4af37");

        p.room.currentPickerIndex++;
        syncRoomState(p.room);
        processNextPick(p.room);
    });

    // 断开连接
    socket.on('disconnect', () => {
        console.log('玩家断开:', socket.id);
        waitingPlayers = waitingPlayers.filter(p => p.socket.id !== socket.id);
        
        let p = findSocketPlayer(socket);
        if (p) {
            broadcastLog(p.room, `⚠️ ${p.player.name} 断开了连接，房间已解散。`, "#dc3545");
            p.room.phase = 'GAME_OVER';
            syncRoomState(p.room);
            delete activeRooms[p.room.id]; // 简单粗暴解散房间
        }
    });
});

function findSocketPlayer(socket) {
    for (let roomId in activeRooms) {
        let room = activeRooms[roomId];
        let player = room.players.find(p => p.socket.id === socket.id);
        if (player) return { room, player };
    }
    return null;
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`服务器运行在 http://localhost:${PORT}`);
});
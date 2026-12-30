const http = require('http');
const crypto = require('crypto');

function createWebSocketServer(httpServer, onConnection) {
    httpServer.on('upgrade', (req, socket, head) => {
        const upgrade = req.headers['upgrade'];
        if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
            socket.destroy();
            return;
        }

        const key = req.headers['sec-websocket-key'];
        if (!key) {
            socket.destroy();
            return;
        }

        const acceptKey = crypto
            .createHash('sha1')
            .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
            .digest('base64');

        const headers = [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${acceptKey}`,
            '\r\n'
        ];

        socket.write(headers.join('\r\n'));

        const client = setupClient(socket, req);
        if (onConnection) onConnection(client, req);
    });
}

function setupClient(socket, req) {
    let buffer = Buffer.alloc(0);

    const client = {
        socket,
        req,
        isAlive: true,
        send: (data) => {
            if (socket.destroyed) return;
            const isBuffer = Buffer.isBuffer(data);
            const opcode = isBuffer ? 0x82 : 0x81; // 0x82 = binary, 0x81 = text
            const payload = isBuffer ? data : Buffer.from(data, 'utf8');
            const length = payload.length;

            let header;
            if (length < 126) {
                header = Buffer.alloc(2);
                header[0] = opcode;
                header[1] = length;
            } else if (length <= 65535) {
                header = Buffer.alloc(4);
                header[0] = opcode;
                header[1] = 126;
                header.writeUInt16BE(length, 2);
            } else {
                header = Buffer.alloc(10);
                header[0] = opcode;
                header[1] = 127;
                header.writeBigUInt64BE(BigInt(length), 2);
            }

            try {
                socket.write(Buffer.concat([header, payload]));
            } catch (e) {}
        },
        close: () => {
            try {
                const closeFrame = Buffer.from([0x88, 0x00]);
                socket.write(closeFrame);
                socket.end();
            } catch (e) {}
        },
        onMessage: null,
        onClose: null
    };

    socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);

        while (buffer.length >= 2) {
            const firstByte = buffer[0];
            const secondByte = buffer[1];
            const opcode = firstByte & 0x0f;
            const isMasked = (secondByte & 0x80) !== 0;
            let payloadLen = secondByte & 0x7f;

            const MAX_PAYLOAD_LEN = 10 * 1024 * 1024; // 10MB cap to prevent memory DoS
            let offset = 2;
            if (payloadLen === 126) {
                if (buffer.length < 4) return;
                payloadLen = buffer.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (buffer.length < 10) return;
                const bigLen = buffer.readBigUInt64BE(2);
                if (bigLen > BigInt(MAX_PAYLOAD_LEN)) {
                    client.close();
                    if (client.onClose) client.onClose();
                    socket.destroy();
                    return;
                }
                payloadLen = Number(bigLen);
                offset = 10;
            }

            if (payloadLen > MAX_PAYLOAD_LEN) {
                client.close();
                if (client.onClose) client.onClose();
                socket.destroy();
                return;
            }

            const maskLen = isMasked ? 4 : 0;
            const totalFrameLen = offset + maskLen + payloadLen;

            if (buffer.length < totalFrameLen) {
                // Wait for complete frame
                return;
            }

            let mask = null;
            if (isMasked) {
                mask = buffer.subarray(offset, offset + 4);
                offset += 4;
            }

            const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
            if (isMasked && mask) {
                for (let i = 0; i < payload.length; i++) {
                    payload[i] ^= mask[i % 4];
                }
            }

            buffer = buffer.subarray(totalFrameLen);

            if (opcode === 0x08) { // Close
                client.close();
                if (client.onClose) client.onClose();
                return;
            } else if (opcode === 0x09) { // Ping
                // Send pong
                const pong = Buffer.from([0x8a, 0x00]);
                socket.write(pong);
            } else if (opcode === 0x01 || opcode === 0x02) { // Text or Binary
                if (client.onMessage) {
                    client.onMessage(opcode === 0x01 ? payload.toString('utf8') : payload);
                }
            }
        }
    });

    socket.on('close', () => {
        if (client.onClose) client.onClose();
    });

    socket.on('error', () => {
        if (client.onClose) client.onClose();
    });

    return client;
}

module.exports = { createWebSocketServer };

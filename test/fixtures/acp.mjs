#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';

const lines = createInterface({input: process.stdin});
const send = message => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n');
const reply = (id, result) => send({id, result});
for await (const line of lines) {
  const request = JSON.parse(line);
  switch (request.method) {
    case 'initialize':
      reply(request.id, {protocolVersion: 1});
      break;
    case 'session/new':
      reply(request.id, {sessionId: 'fixture-session'});
      break;
    case 'session/prompt':
      send({id: 'permission', method: 'session/request_permission', params: {}});
      break;
    default:
      if (request.id !== 'permission' || request.result?.outcome?.outcome !== 'cancelled') process.exit(1);
      writeFileSync('proof.txt', 'from acp');
      reply(3, {stopReason: 'end_turn', usage: {inputTokens: 1}});
  }
}

#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';

const lines = createInterface({input: process.stdin});
const send = message => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n');
const reply = (id, result) => send({id, result});
let promptId;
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
      promptId = request.id;
      if (request.params.prompt.some(block => block.text?.includes('Hold for ACP cancellation'))) {
        writeFileSync('ready.txt', 'waiting');
        break;
      }
      send({id: 'permission', method: 'session/request_permission', params: {
        sessionId:'fixture-session', toolCall:{toolCallId:'fixture-tool'}, options:[],
      }});
      break;
    case 'session/cancel':
      if (request.params?.sessionId !== 'fixture-session') process.exit(1);
      writeFileSync('cancelled.txt', 'session/cancel');
      reply(promptId, {stopReason:'cancelled'});
      break;
    default:
      if (request.id !== 'permission' || request.result?.outcome?.outcome !== 'cancelled') process.exit(1);
      writeFileSync('proof.txt', 'from acp');
      reply(promptId, {stopReason: 'end_turn', usage: {inputTokens: 1}});
  }
}

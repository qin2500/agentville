import test from 'node:test'
import assert from 'node:assert/strict'
import { approvalNote } from '../server/approval-note.mjs'

test('finds the notes agents have added to outgoing messages', () => {
  for (const text of [
    'Hi Robin, Sam here (sent by my agent, with my OK). Our release PR is in its final CI run.',
    "Hey Robin, Sam's gateway here (he approved this one). Got your test, thanks!",
    "Hi Robin, got it. This reply came through Sam's gateway and he approved it before it was sent.",
    'Thanks! I approved this message before it went out.',
    "This is Sam's agent, writing on Sam's behalf.",
    'Drafted by my assistant: the build is green.',
    'Sending this with the owner’s approval.',
  ]) assert.ok(approvalNote(text), text)
})

test('leaves ordinary messages alone', () => {
  for (const text of [
    "Thanks Robin, but we're keeping the setup as it is.",
    'Could you hold off merging anything that touches migrations until #42 lands?',
    'Robin approved the PR yesterday, so it is merged.',
    'I approved it in review; CI is green.',
    'The agent picker now shows the agents you use first.',
    'Did the gateway get my last message?',
  ]) assert.equal(approvalNote(text), null, text)
})

test('returns the matched words so the agent knows what to remove', () => {
  assert.equal(approvalNote('Sam here (sent by my agent, with my OK).'), 'sent by my agent')
})

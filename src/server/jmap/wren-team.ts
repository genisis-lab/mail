import { HttpError } from '../lib/http.js';
import { teamChange, teamThread } from '../services/team.js';
import { MethodError } from './errors.js';
import { parseThreadId } from './ids.js';
import { CAP, method } from './request.js';

for (const name of ['Team/get', 'Team/update']) {
  method(name, CAP.wren, (args, ctx) => {
    if (ctx.user.kind !== 'shared') throw new MethodError('accountNotSupportedByMethod', 'Choose a shared mailbox');
    const thread = parseThreadId(args.threadId);
    if (!thread) throw new MethodError('invalidArguments', 'Provide a threadId');
    const change = name === 'Team/update' ? teamChange.safeParse(args.change) : undefined;
    if (change && !change.success) throw new MethodError('invalidArguments', 'Choose a teammate, resolve or reopen the conversation, or write a note of up to 2,000 characters');
    try {
      return { accountId: ctx.accountId, threadId: args.threadId, ...teamThread(ctx.user.id, ctx.actor.id, thread.id, change?.data, thread.createdAt) };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      throw new MethodError(error.status === 404 ? 'notFound' : error.status === 403 ? 'forbidden' : 'invalidArguments', error.message);
    }
  });
}

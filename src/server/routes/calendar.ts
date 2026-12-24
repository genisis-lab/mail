/** The Calendar page: a range of days, and the events people add themselves. */
import { Hono } from 'hono';
import { get } from '../db/index.js';
import { notFound } from '../lib/http.js';
import { domainOf } from '../lib/addr.js';
import { body, intParam, type AppEnv } from '../http/context.js';
import { calendarEvents, checkRange, createEvent, deleteEvent, eventFile, eventSchema, icsDownload, type CalendarEventRow, updateEvent } from '../services/calendar.js';

export const calendarRoutes = new Hono<AppEnv>();

/** Everything on the calendar from `from` to `to` (ms): the person's own events and the invitations in their mail. */
calendarRoutes.get('/', async (c) => {
  const from = Number(c.req.query('from'));
  const to = Number(c.req.query('to'));
  checkRange(from, to);
  return c.json(await calendarEvents(c.get('user').id, from, to));
});

calendarRoutes.post('/events', async (c) => {
  const e = await body(c, eventSchema);
  return c.json({ id: createEvent(c.get('user').id, e) });
});

calendarRoutes.put('/events/:id', async (c) => {
  const id = intParam(c, 'id');
  const e = await body(c, eventSchema);
  updateEvent(c.get('user').id, id, e);
  return c.json({ ok: true });
});

calendarRoutes.delete('/events/:id', (c) => {
  deleteEvent(c.get('user').id, intParam(c, 'id'));
  return c.json({ ok: true });
});

/** The event as a .ics file, to add to another calendar app. */
calendarRoutes.get('/events/:id/event.ics', (c) => {
  const user = c.get('user');
  const row = get<CalendarEventRow>('SELECT * FROM calendar_events WHERE id = ? AND user_id = ?', [intParam(c, 'id'), user.id]);
  if (!row) throw notFound('Event not found');
  return icsDownload(eventFile(row, domainOf(user.email)), row.title);
});

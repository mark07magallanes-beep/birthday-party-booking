# Birthday Party Booking (Express + MongoDB)

1. Install Node.js and MongoDB Community Server (or a free MongoDB Atlas cluster).
2. In this folder run: `npm install`
3. Copy `.env.example` to `.env` and set `MONGODB_URI` and `JWT_SECRET`.
4. Run: `npm start`, then open http://localhost:3000

## How it works
1. **Log in** with one account (name, email, password). There is a single kind of account.
2. **Choose a role** on the next page: Guest or Host. Switch any time from the top bar.
3. **Guest**: sees every invitation sent to their account email, with who invited them. They can **Confirm** or say **Can't go**, and change their answer later.
4. **Host**: creates as many birthday parties as they want (who it's for, date, time, venue, message), then invites people to each party by name and email. The host sees each person's answer (Confirmed / Pending / Declined).

A guest sees an invitation when the host invites the same email the guest signed up with.

API: POST `/api/register`, `/api/login`, `/api/logout`, GET `/api/me`;
host: GET/POST `/api/parties`, DELETE `/api/parties/:id`, POST `/api/parties/:id/invites`, DELETE `/api/invites/:id`;
guest: GET `/api/invitations`, POST `/api/invitations/:id/respond`.


## Dashboard and birthday calendar
The host view includes a dashboard with party, upcoming birthday, invitation, and confirmed-guest totals. The monthly calendar is interactive: birthday dates are highlighted, dates can be selected, and the selected date shows the scheduled celebration details. Use the month arrows to navigate or Today to return to the current date.

## Invitations
Hosts can add a guest by name and email using **Send invitation**. This creates an invitation in PartyBook; the guest can log in with that same email address and see it under **My invitations**, then confirm or decline. The current project does not send outbound email notifications. To deliver email automatically, configure an email provider/SMTP service and add its credentials and sending workflow.

## Invite link
Every party has its own invite link, like `https://your-address/join/AbC123xyz`. Hosts see it on each party card and can press **Copy link**.

A guest who opens the link sees who invited them and the party details, then logs in or creates an account. They are added to that party's guest list automatically with their account name and email, and they confirm or decline under **My invitations**. The host sees the answer on the party card, as with invitations added by email.

Setup:
1. Guests cannot open `localhost`. Use a public address: run `ngrok http 3000`, or deploy the app.
2. Put that address in `.env` so links use it: `PUBLIC_URL=https://your-address` (no trailing slash). Restart `npm start` after changing it.

Parties created before this feature get an invite link automatically the next time the server starts.

API: GET `/api/join/:code` (public party preview), POST `/api/join/:code` (logged-in guest joins).


## Messages (host and guest)
Every invitation has its own private conversation between the party's host and that guest. Hosts press **💬 Message** on a guest row; guests press **💬 Message host** on an invitation card. A red number shows unread messages. The chat window refreshes every 5 seconds while it is open.

Only the party's host and the guest invited (matched by account email) can read or send in a thread. Messages are limited to 1000 characters, 20 per minute per user, and are deleted when the invitation or party is deleted. Messages do not send email notifications.

API: GET/POST `/api/invites/:id/messages`.


## Edit a party, past parties, reminders and table numbers
- **Edit party**: hosts press **Edit** on an upcoming party to change who it is for, the date, time, venue or message. If the date, time or venue changed, guests can be sent a message about it (tick the box in the edit window). API: PUT `/api/parties/:id`.
- **Past parties**: dates in the past can't be picked when creating or editing. Once a party's date has gone by it moves to **Past parties** (host) or **Past invitations** (guest) and is locked: it can't be edited, no one can be invited or removed, no one can join by link, and answers can't be changed. Messages and **Delete party** still work.
- **Reminders**: the host dashboard lists parties in the next 7 days with guests who haven't answered and guests without a table. Guests get a **Reminders** list and a countdown ("Tomorrow", "In 3 days") on each invitation. A host can press **Remind pending guests** on a party card to send a reminder message to everyone who hasn't answered (once every 6 hours). API: POST `/api/parties/:id/remind`. Reminders are in-app messages, not emails.
- **Table numbers**: on each guest row the host types a table (up to 10 characters, e.g. `5` or `A2`) and presses **Set table**. The guest sees it on their invitation. API: PATCH `/api/invites/:id/table`.

"Past" uses the date on the computer running the server, so run it in the same time zone as your guests.

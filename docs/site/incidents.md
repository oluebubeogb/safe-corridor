---
title: Incidents and alarms
area: Operations
order: 40
access: staff
pages: /control, /app/agency, /admin/settings, /console
summary: Alarm levels, acknowledgement timers, escalation, agency sharing and proximity alerts.
---

## Triggers and severity {#triggers}
Incidents come from a driver panic, a duress PIN, a crash, a long stop, a route deviation, signal loss in a risk zone, a geofence zone (no-go and restricted zones, see [Geofences](/docs/geofences)), or a staff report. Panic, duress, security and crash alarms are high severity.

## Acknowledgement timers {#ack-timers}
A new alarm must be acknowledged within the operator's timer (the platform default is 2 minutes; each operator can set its own on its organisation page, and changes apply to the next alarm). If nobody acknowledges, it escalates up the ladder: step 1 notifies the operator's staff, step 2 the central 24/7 room, then reminders repeat until someone acknowledges. The central room takes over after the ladder.

## Acting on an incident {#actions}
Staff can **Acknowledge**, **Confirm**, mark **False alarm** (with a reason) or close with an outcome. Notes and call logs are written to the timeline and the audit log. AI suggestions (severity, a brief for agencies) are applied only when you press Apply or Publish.

The incident timeline is a hash chain: each entry is linked to the one before, and the page shows whether the chain is verified. *Confirm emergency* starts the legal hold and next-of-kin messages. *False alarm* and *Close* need a written reason or outcome in the note box first. The note box doubles as the call log: who you spoke to and what they said.

## Agency sharing {#agency-sharing}
High-severity incidents of the matching kind, in the covered states, are shared with an agency automatically. Sharing is incident-scoped: an officer sees an incident only while it is shared with their agency (48 hours, or until it is closed), and every view is logged. Agency briefs contain no names, phones or NIN.

An agency can also have an external platform (for example the Nigeria Police NPF ERP). When an incident is shared with that agency, Safe Corridor posts it to every matching platform target too. NPF receives `POST /integrations/v1/incidents` with a bearer token; another platform receives the same JSON at the HTTPS address set for it. A state target wins for its state, otherwise the national target is used. For NPF, FCT means national. The external incident ID is stable and retries send the same JSON, so the platform can ignore duplicates. Only the trigger, severity, location, operator, vehicle, trip code and incident report are sent, never passenger names, phones or NIN. The timeline shows when the post succeeded or failed.

## Proximity alerts {#proximity-alerts}
When a panic, duress, security, crash or staff-confirmed incident happens, drivers of other active trips nearby, or heading towards it on the same corridor, get an alert they must acknowledge (SMS after 2 minutes). It is rate-limited: one scan per incident per minute, at most 3 alerts per driver per 10 minutes, and one per incident per trip. It is never shown on the public map. The super admin switches it on or off under Platform settings.

## Duress PIN {#duress}
The driver has a cancel PIN and a duress PIN. In danger, entering the duress PIN where the app asks to cancel looks like a normal cancel but silently alerts the control room. Operators set the PINs on the driver's row under Fleet and routes.

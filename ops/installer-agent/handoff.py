"""Transfer unresolved monitor tasks only. Never replay an original quote."""
from datetime import datetime, timezone, timedelta
from psycopg2.extras import RealDictCursor, Json
from rules import ACTOR, utc
import json, re

MONITOR = 'Vicrez quote delivery monitor'
UNKNOWN = 'Your request is saved, but notification delivery needs review. No shop receipt or appointment is confirmed.'
UNCONFIRMED = ('Delivery remains unconfirmed after ten minutes. Inspect the provider evidence; do not resend an accepted message blindly.'
               ' No appointment is confirmed. Open https://installers.vicrez.com/admin/inquiries and search this reference.')
def recognized(sid, f, task):
    if not f or not task or f['actor'] != MONITOR or task['actor'] != MONITOR:
        return False
    if (f['state'] != 'new' or task['workflow'] != 'open' or task['assigned_to'] or task['kind'] != 'inquiry'
        or task['record_id'] != str(sid) or task['note'] != f['note']):
        return False
    ref = 'VZ-' + str(sid)
    if task['version']==1 and f['note']==ref+': '+UNCONFIRMED and f['public_message']==UNKNOWN:
        return True
    return bool(task['version']==2 and not f['public_message'] and re.fullmatch(
        ref+r' delivery confirmed by the email provider at [0-9-]{10} [0-9:]{8} UTC\. No shop response is recorded in the directory\. Check for a direct conversation before following up\. Do not resend the original inquiry\.',f['note']))

def assessment(r, inventory, live_worker, now):
    links = r.get('deliveries') or []
    sid = r['submission_id']
    mailbox = (r.get('email') or '').lower().strip()
    related = sorted({other['submission_id'] for other in inventory if other['submission_id']!=sid and
        (other.get('email') or '').lower().strip()==mailbox and abs(utc(other['created_at'])-utc(r['created_at']))<=timedelta(days=30)})
    confirmed = sum(d.get('state')=='accepted' and (d.get('provider_delivery') or {}).get('state')=='delivered' for d in links)
    info = dict(total=len(links),confirmed=confirmed,related=related)
    if not live_worker or not mailbox or r.get('intake_review',{}).get('state') not in ('verified','released'):
        return 'blocked',info
    if (r.get('customer_action') or {}).get('state')!='open' or r.get('routing_state')!='matched':
        return 'blocked',info
    if not links or confirmed!=len(links):
        if (len(links)==1 and not related and links[0].get('state')=='accepted'
            and not links[0].get('response_state') and (links[0].get('provider_delivery') or {}).get('state')=='unconfirmed'
            and now-utc(r['created_at'])<timedelta(hours=1)):
            return 'waiting_receipt',info
        return 'delivery_review',info
    if any(d.get('response_state') for d in links):
        return 'responded',info
    if related:
        return 'overlap',info
    if any(not d.get('accepted_at') or not d.get('job_id') or not isinstance(d.get('response_link_expires_at'),(int,float))
           or d['response_link_expires_at']<=now.timestamp() for d in links):
        return 'check_direct',info
    if now-utc(r['created_at'])>=timedelta(hours=72):
        return 'check_direct',info
    if len(links)!=1 or any(utc(d['accepted_at'])>now for d in links):return 'check_direct',info
    if any((now-utc(d['accepted_at']))<timedelta(hours=48) for d in links):
        return 'monitoring',info
    return 'eligible',info

def summary(reason, info):
    count = str(info['confirmed'])+' of '+str(info['total'])+' shop notifications confirmed. '
    hint = {'waiting_receipt':'Recheck the provider receipt at one hour. No reminder until delivery is confirmed.',
            'delivery_review':'Review unmatched delivery evidence. Do not resend the original or contact another shop.',
            'responded':'Review the recorded shop response and confirm the outcome.',
            'check_direct':'Check for direct customer contact before any follow-up. No automatic catch-up email.',
            'overlap':'Check for a direct conversation or duplicate outreach before following up.',
            'monitoring':'Monitor delivery and response until the 48-hour reminder check.',
            'eligible':'One shop reminder may be sent only after fresh eligibility checks.',
            'handoff_hold':'Check direct contact and delivery restrictions before follow-up.',
            'reminded':'One shop reminder was queued. Verify any direct replies before further contact.'}[reason]
    if info['related']:
        hint += ' Same customer as '+', '.join('VZ-'+str(i) for i in info['related'][:6])+'. Keep each request separate.'
    return count+hint

def process(agent, r, inventory, worker, *, allow_reminders=False):
    # This path owns only a delivery-monitor handoff. It never contacts customers.
    sid=r['submission_id']; key='inquiry:'+str(sid)
    now=datetime.now(timezone.utc)
    reason,info=assessment(r,inventory,worker,now)
    if reason=='blocked':return 'blocked'
    if not agent.live:return reason
    reminder=None
    if reason=='eligible' and not allow_reminders:
        reason='monitoring'
    if reason=='eligible' and allow_reminders:
        if len(r['deliveries'])==1:
            d=r['deliveries'][0]
            if d.get('unanswered_over_48h'):
                reminder=agent.rfq('reminder-check',{'job_id':d['job_id']},allow_conflict=True)
                if reminder and (reminder.get('submission_id')!=sid or reminder.get('reference')!='VZ-'+str(sid)
                    or not reminder.get('recipient') or reminder.get('customer_email','').strip().lower()!=r['email'].strip().lower()):
                    reminder=None
        if not reminder:reason='handoff_hold'
    with agent.db:
        with agent.db.cursor(cursor_factory=RealDictCursor) as q:
            q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',(key,))
            q.execute('SELECT pg_advisory_xact_lock(19312,hashtext(%s))',(str(sid),))
            q.execute('SELECT * FROM directory_action_assignments WHERE task_key=%s FOR UPDATE',(key,))
            task=q.fetchone()
            q.execute('SELECT * FROM directory_inquiry_followup WHERE submission_id=%s FOR UPDATE',(sid,))
            f=q.fetchone()
            q.execute('SELECT * FROM directory_automation_cases WHERE task_key=%s FOR UPDATE',(key,))
            case=q.fetchone()
            partial=bool(case and case['paused'] and case['evidence'].get('reason')=='delivery_review')
            if not case:
                if not recognized(sid,f,task):return 'untouched'
                q.execute("""SELECT 1 FROM directory_notifications WHERE kind='staff' AND record_id=%s
                    AND starts_with(event_key,%s) LIMIT 1""",(str(sid),'quote-delivery:'+str(sid)+':delivery_unconfirmed:'))
                if not q.fetchone():return 'untouched'
            elif (not case['evidence'].get('monitor_handoff') or (case['paused'] and not partial) or case['owner_name']!=ACTOR
                  or case['zendesk_ticket_id'] or not task or task['assigned_to'] or task['actor']!=ACTOR
                  or task['workflow']!=('open' if partial else 'waiting') or not f or f['state']!='new' or f['actor']!=ACTOR
                  or f['note']!=case['next_step'] or task['note']!=case['next_step'] or task['version']!=case['evidence'].get('version')
                  or f['public_message']!=case['evidence'].get('public')):
                return 'untouched'
            if partial:
                # A late receipt updates staff evidence only. No late reminder.
                reminder=None
                if reason in ('eligible','monitoring','handoff_hold'):reason='check_direct'
            q.execute("""SELECT 1 FROM directory_review_audit WHERE
                ((kind='inquiry' AND record_id=%s) OR (kind='action-task' AND record_id=%s))
                AND NOT ((action='provider_delivery_reconciled' AND actor='Directory delivery review dc19fb5'
                          AND (note=%s OR %s))
                     OR (kind='inquiry' AND actor=%s AND action IN ('monitor_handoff','monitor_recheck')))
                LIMIT 1""",(str(sid),key,f['note'],bool(case),ACTOR))
            if q.fetchone():return 'untouched'
            q.execute("""SELECT 1 FROM directory_automation_messages WHERE kind='inquiry' AND record_ids @> %s::jsonb LIMIT 1""",(Json([sid]),))
            if q.fetchone():return 'untouched'
            if case and case['evidence'].get('reason')=='reminded':
                if reason in ('eligible','monitoring','handoff_hold'):return 'unchanged'
            if reminder:
                q.execute("""SELECT 1 FROM directory_notifications WHERE
                 (kind='inquiry-reminder' AND reference=%s) OR (lower(recipient)=lower(%s) AND
                 state IN ('failed','held','not_delivered','uncertain')) LIMIT 1""",('VZ-'+str(sid),reminder['recipient']))
                if not q.fetchone():
                    q.execute("""INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome,public_message)
                    VALUES(%s,'inquiry-reminder',%s,%s,%s,'inquiry_reminder','provider-confirmed-handoff')
                    ON CONFLICT(event_key) DO NOTHING RETURNING id""",('inquiry-reminder:'+d['job_id'],d['job_id'],reminder['recipient'],reminder['reference']))
                    reason='reminded' if q.fetchone() else 'handoff_hold'
                else:reason='handoff_hold'
            step=summary(reason,info)
            if case and case['evidence'].get('reason')==reason and case['next_step']==step and (partial or case['next_check_at']>now):return 'unchanged'
            staff=reason not in ('monitoring','eligible','reminded','waiting_receipt')
            due=min(now,task['due_at'] or now) if staff else now+timedelta(hours=1)
            public=('Delivery to at least one shop is confirmed. We are checking the remaining notifications.' if info['confirmed'] else UNKNOWN) if reason=='delivery_review' else ''
            if reason=='waiting_receipt':public=UNKNOWN
            if reason=='reminded':due=now+timedelta(hours=24)
            q.execute("""UPDATE directory_action_assignments SET actor=%s,note=%s,due_at=%s,workflow=%s,
                version=version+1,updated_at=NOW() WHERE task_key=%s""",(ACTOR,step,due,'open' if staff else 'waiting',key))
            q.execute("""UPDATE directory_inquiry_followup SET actor=%s,note=%s,next_followup_at=%s,
                public_message=%s,updated_at=NOW() WHERE submission_id=%s""",(ACTOR,step,due,public,sid))
            ev={'monitor_handoff':True,'reason':reason,'version':task['version']+1,'public':public,**info}
            agent.save_case(q,'inquiry',sid,'staff_attention' if staff else 'monitoring',step,due,ev=ev,paused=staff)
            q.execute("""INSERT INTO directory_review_audit(kind,record_id,actor,action,note,before_data,after_data)
               VALUES('inquiry',%s,%s,%s,%s,%s,%s)""",(str(sid),ACTOR,'monitor_recheck' if case else 'monitor_handoff',
               step,Json({'followup':f,'assignment':task},dumps=lambda v:json.dumps(v,default=str)),Json(ev)))
            return reason

def reconcile(agent, inventory=None, worker=False, *, allow_reminders=True):
    candidates=agent.query("""SELECT f.submission_id FROM directory_inquiry_followup f
      JOIN directory_action_assignments a ON a.task_key='inquiry:'||f.submission_id
      LEFT JOIN directory_automation_cases c ON c.task_key=a.task_key
      WHERE a.assigned_to IS NULL AND f.state='new' AND a.actor=f.actor AND
      ((a.actor=%s AND a.workflow='open' AND c.task_key IS NULL) OR
       (a.actor=%s AND c.owner_name=a.actor AND (NOT c.paused OR c.evidence->>'reason'='delivery_review') AND c.evidence?'monitor_handoff'))""",(MONITOR,ACTOR))
    if not candidates:return {}
    if inventory is None:inventory,worker=agent.current_requests()
    ids={int(i['submission_id']) for i in candidates}
    result={}
    if ids-{r['submission_id'] for r in inventory}:
        raise RuntimeError('missing_monitor_requests')
    for r in inventory:
        if r['submission_id'] in ids:
            result[str(r['submission_id'])]=process(agent,r,inventory,worker,allow_reminders=allow_reminders)
    return result

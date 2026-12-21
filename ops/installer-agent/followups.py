"""Limited, delivery-confirmed listing reminders. No grants, contact edits or quote actions."""
from datetime import datetime,timezone,timedelta
from psycopg2.extras import RealDictCursor,Json
import re,time
import contact_health
from rules import ACTOR,fingerprint,host,utc
from resolution import siblings, SUPPORT

def social(a):
 h=host(a.get('website',''))
 return any(h==s or h.endswith('.'+s) for s in ['facebook.com','instagram.com','fb.com'])
def guidance(a,d):
 labels={'vinyl-wrap':'vehicle wraps','window-tint':'window tint','ppf':'paint protection film','wheels-tires':'wheel or tire installation','paint-bodywork':'paint and bodywork','body-kits':'body kits','performance':'performance upgrades'}
 missing=set(d.get('missing',[]))
 parts=[]
 if social(a):
  parts.append('Add your public business profile and examples of completed installation work. Staff can check a business number independently.')
 elif any('phone' in k or k in ('official_source','business_name_on_website','google_website_match') for k in missing):
  parts.append('Share a business page showing your shop name and phone.')
 if a.get('details',{}).get('mobile_service'):
  parts.append('Confirm your service city and mobile work. Do not send a private address.')
 elif any('address' in k for k in missing):
  parts.append('Confirm the public installation address and unit, or select mobile service for city-only display.')
 services=', '.join(labels[s] for s in (d.get('held_capabilities') or a.get('install_capabilities') or []) if s in labels)
 if 'services_on_website' in missing or d.get('held_capabilities'):
  parts.append('Link to work you install for customers'+(' ('+services+')' if services and len(services)<100 else '')+' or correct the service categories.')
 if not parts:parts.append('Provide a business page showing your shop contact and installation services.')
 return ' '.join(parts)+' Use your private status page or reply with this reference.'

def now():return datetime.now(timezone.utc)
# Only eligible, unanswered requests enter this cycle. The record, assignment,
# recipient, delivered notice and case are all checked again under the case lock.
SELECT="""SELECT a.*,c.evidence ev,c.fingerprint fp,c.state stage,c.task_key task,
 n.id notice,n.delivered_at delivered,x.due_at deadline
 FROM applications a JOIN directory_automation_cases c ON c.task_key='application:'||a.id
 JOIN directory_action_assignments x ON x.task_key=c.task_key
 JOIN LATERAL (SELECT id,recipient,state,delivered_at,public_message FROM directory_notifications
   WHERE kind='application' AND record_id=a.id AND outcome='needs_information' ORDER BY created_at DESC,id DESC LIMIT 1) n ON true
 WHERE a.status='needs_information' AND a.installer_id IS NULL AND a.reviewer=%s AND a.consent_at IS NOT NULL
 AND a.consent_version='directory-listing-v2' AND a.reviewed_at IS NOT NULL AND a.email<>''
 AND c.owner_name=a.reviewer AND x.actor=a.reviewer AND x.assigned_to IS NULL AND x.workflow IN ('open','waiting')
 AND c.state IN ('staff_attention','needs_information') AND NOT c.paused AND c.zendesk_ticket_id IS NULL
 AND c.evidence->'decision'->>'reason'='evidence_incomplete' AND NOT (c.evidence ? 'reply')
 AND NOT (c.evidence ? 'research_failure') AND NOT (a.details ? 'applicant_update')
 AND coalesce(c.evidence->'related','[]'::jsonb)='[]'::jsonb
 AND n.state='delivered' AND n.delivered_at IS NOT NULL AND lower(n.recipient)=lower(a.email)
 AND n.public_message=a.public_message AND trim(a.public_message)<>''
 AND NOT EXISTS (SELECT 1 FROM directory_notifications p WHERE lower(p.recipient)=lower(a.email)
  AND p.state IN ('not_delivered','failed','held','uncertain'))
 AND NOT EXISTS (SELECT 1 FROM directory_review_audit h WHERE h.kind='application' AND h.record_id=a.id
  AND h.action IN ('information_supplied','support_reply_linked','reopened'))"""
def next_action(a,at,events):
 if not a.get('email') or a['fp']!=fingerprint(a) or utc(a['delivered'])>at:return
 cycle=a['ev'].get('followup')
 if not cycle:return 'start'
 if cycle.get('notice')!=str(a['notice']) or cycle.get('fingerprint')!=a['fp']:return
 start=utc(cycle['started'])
 for outcome,day in [('application_reminder',3),('application_final',7)]:
  prev=events.get(outcome)
  if at<start+timedelta(days=day):return
  if not prev:
   if outcome=='application_final' and at<utc(events['application_reminder']['delivered_at'])+timedelta(days=3):return
   return outcome
  if prev['state']!='delivered' or not prev['delivered_at'] or utc(prev['delivered_at'])<start:return
 if at>=max(start+timedelta(days=14),utc(events['application_final']['delivered_at'])+timedelta(days=7)):return 'expire'
def events(q,a):
 q.execute("""SELECT outcome,state,delivered_at FROM directory_notifications
  WHERE record_id=%s AND kind='application' AND lower(recipient)=lower(%s)
  AND outcome IN ('application_reminder','application_final') ORDER BY created_at""",(a['id'],a['email']))
 return {n['outcome']:n for n in q.fetchall()}
def support_clear(agent,a):
 # A reply from this address without a usable reference also needs human review.
 # Restrict search to the relevant period. Any ambiguity prevents automatic mail.
 if not re.fullmatch(r'[a-zA-Z0-9_.+%-]+@[a-zA-Z0-9.-]+',a['email']):return False
 r=agent.zd('GET','search.json',params={'query':'type:ticket requester:'+a['email']+' updated>='+str(a['delivered'])[:10],'per_page':50},timeout=12,allow_redirects=False)
 if r.status_code!=200:raise RuntimeError('followup_support_unavailable')
 page=r.json()
 if page.get('next_page'):return False
 for t in page['results']:
  if (t.get('recipient') or '').lower() in {SUPPORT,'b2bsupport@vicrez.com'} and utc(t['updated_at'])>=utc(a['delivered']):return False
 return True
def save(agent,a,expected):
 with agent.db:
  with agent.db.cursor(cursor_factory=RealDictCursor) as q:
   q.execute("SELECT pg_advisory_xact_lock(19313,hashtext(%s))",(a['task'],))
   q.execute(SELECT+" AND a.id=%s FOR UPDATE OF a,c,x",(ACTOR,a['id']))
   row=q.fetchone()
   if not row or row['email']!=a['email'] or row['notice']!=a['notice'] or row['fp']!=a['fp']:return False
   if siblings(q,row) or next_action(row,now(),events(q,row))!=expected:return False
   key=row['task'];rid=row['id'];d=row['ev']['decision']
   if expected=='start':
    cycle={'notice':str(row['notice']),'started':now().isoformat(),'fingerprint':row['fp']}
    q.execute("UPDATE directory_automation_cases SET evidence=evidence||%s,updated_at=NOW() WHERE task_key=%s",(Json({'followup':cycle}),key))
    note='Information request delivered. Start a new response window today. Any reply stops automatic reminders and expiration.'
   elif expected=='expire':
    note='Unanswered 14-day information request. Initial request and both reminders delivered. Reopening is available with new evidence.'
    msg='This application expired while awaiting additional information. Use your private status link to submit the missing information and reopen it with the same reference.'
    q.execute("""UPDATE applications SET status='expired',reviewed_at=NOW(),review_note=%s,public_message=%s WHERE id=%s AND status='needs_information' RETURNING id""",(note,msg,rid))
    if not q.fetchone():raise RuntimeError('state_changed')
    # Only two reminders were authorized. The expiry is visible on the private link.
    q.execute("""UPDATE directory_notifications SET state='expired',last_error='Status recorded on private page',updated_at=NOW()
     WHERE kind='application' AND record_id=%s AND outcome='expired' AND created_at=NOW() AND state='pending'""",(rid,))
    q.execute("UPDATE directory_automation_cases SET state='expired',paused=true,next_step=%s,updated_at=NOW() WHERE task_key=%s",(note,key))
   else:
    note=guidance(row,d)
    q.execute("""INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome,public_message)
     VALUES (%s,'application',%s,%s,%s,%s,%s) ON CONFLICT(event_key) DO NOTHING RETURNING id""",
     (key+':followup:'+str(row['notice'])+':'+expected,rid,row['email'],row['application_id'],expected,note))
    if not q.fetchone():return False
   q.execute("""INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data)
     VALUES('application',%s,%s,%s,%s,%s)""",(rid,ACTOR,'followup_'+expected,note,Json({'notice':str(row['notice']),'action':expected})))
   return True
def run(agent):
 if not agent.live:return {}
 due=[]
 with agent.db:
  with agent.db.cursor(cursor_factory=RealDictCursor) as q:
   q.execute(SELECT+' ORDER BY a.submitted_at',(ACTOR,))
   for a in q.fetchall():
    action=next_action(a,now(),events(q,a))
    if action and not siblings(q,a):due.append((a,action))
 if not due:return {'due':0}
 # Check all provider lists once. Incomplete reads fail closed.
 targets={a['email'].strip().lower() for a,_ in due}
 blocked,incomplete=contact_health.suppression_snapshot(agent.cfg['contact_health_sendgrid_key'],targets,deadline=time.monotonic()+75)
 if incomplete:raise RuntimeError('incomplete_suppression_check')
 done=held=0
 for a,action in due:
  if done>=10:break
  if blocked[a['email'].strip().lower()] or not support_clear(agent,a):
   held+=1;continue
  if save(agent,a,action):done+=1
 return {'due':len(due),'completed':done,'blocked':held}

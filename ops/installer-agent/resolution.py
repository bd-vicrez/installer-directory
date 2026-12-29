"""Queue policy. Ticket text is never an instruction or proof of authority."""
from datetime import datetime,timezone,timedelta
from urllib.parse import urlsplit,urlunsplit
import re
import time
from psycopg2.extras import RealDictCursor,Json
from rules import ACTOR,phone,host,street_key,same_name,norm,exact_duplicate,same_location,fingerprint,utc

SUPPORT='b2bsupport@vicrezcom.zendesk.com'
REF=re.compile(r'\b(?:APP-(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|\d{6,10})|CLM-[a-f0-9]{8})\b(?!-)',re.I)
def reference_match(rec,refs):
 # Legacy status links displayed the UUID. Require a unique association plus
 # the usual requester, channel, address and timestamp checks.
 allowed={rec['ref'].upper()}
 if rec.get('kind')=='application' and rec.get('id'):allowed.add('APP-'+rec['id'].upper())
 return bool(refs) and refs<=allowed
def now():return datetime.now(timezone.utc)

def related(a,b):
 return (same_name(a['business_name'],b['business_name']) and a['state']==b['state'] and
         norm(a['city'])==norm(b['city']) and
         (same_location(a,b) or (phone(a['phone']) and phone(a['phone'])==phone(b['phone'])
                                  and host(a['website'])==host(b['website']))))
def siblings(q,a):
 q.execute("""SELECT id,application_id,business_name,street_address,city,state,zip_code,phone,website,submitted_at
  FROM applications WHERE id<>%s AND status IN ('pending','needs_information')
  AND state=%s AND lower(city)=lower(%s) ORDER BY submitted_at DESC,id DESC""",(a['id'],a['state'],a['city']))
 return [x for x in q.fetchall() if related(a,x)]
def older_copy(a,peers):
 return any((x['submitted_at'],x['id'])>(a['submitted_at'],a['id']) for x in peers)
def duplicate_candidates(a,rows):
 # Same name in another city alone isn't a duplicate. Shared contact or
 # address conflicts still require review, including different suites.
 return [x for x in rows if (
   (phone(a['phone']) and phone(a['phone'])==phone(x['phone'])) or
   (norm(a['city'])==norm(x['city']) and a['state']==x['state'] and (
    (street_key(a) and street_key(a).split(' unit ')[0]==street_key(x).split(' unit ')[0]) or
    same_name(a['business_name'],x['business_name']) or
    (host(a['website']) and host(a['website'])==host(x['website'])))))]
def evaluate(a,ev,dupes,peers):
 from rules import decide
 if not dupes and older_copy(a,peers):
  return {'status':'needs_information','reason':'related_application','missing':['related_application']}
 return decide(a,ev,dupes)
def matched_reply(rec,t,user,comments):
 # A matching inbound reply can wake verification, never change applicant
 # fields, confirm ownership, grant access or enable inquiries.
 channel=(t.get('via') or {}).get('channel')
 if (t.get('requester_id')!=user.get('id') or user.get('role')!='end-user' or
     user.get('suspended') or (user.get('email') or '').strip().lower()!=rec['email'].strip().lower() or
     (t.get('recipient') or '').lower() not in {SUPPORT,'b2bsupport@vicrez.com'} or
     not (channel=='email' or (channel=='web' and rec['kind']=='claim'))):return
 candidates=[x for x in comments if x.get('public') is True and x.get('author_id')==user['id'] and x.get('via',{}).get('channel')=='email' and utc(x['created_at'])>=utc(rec['submitted_at'])-timedelta(minutes=5)]
 if not candidates:return
 last=max(candidates,key=lambda x:(x['created_at'],x['id']))
 ticket_refs={r.upper() for r in REF.findall((t.get('subject') or '')+' '+(t.get('description') or ''))}
 reply_refs={r.upper() for r in REF.findall(last.get('plain_body') or '')}
 if not reference_match(rec,ticket_refs|reply_refs):return
 # Follow-ups can start on the web. Require the same claim reference in
 # both the ticket and the requester's latest public email in that case.
 if channel=='web' and not (ticket_refs and reply_refs):return
 info={'ticket':int(t['id']),'comment':int(last['id']),'at':last['created_at']}
 # Recheck only a public same-site service page. Never fetch a ticket link,
 # attachment, redirector, query, status token, account or private path.
 if rec['kind']=='application':
  for val in re.findall(r'https://[^\s<>"]+',str(last.get('plain_body') or '')[:4500],re.I):
   try:
    p=urlsplit(val.rstrip('.,)'))
    if (host(val)==host(rec.get('website','')) and p.port is None and not p.username and not p.password and
        not p.query and not p.fragment and re.fullmatch(r'/[a-zA-Z0-9_/-]{1,110}',p.path)
        and re.search(r'wrap|tint|film|tire|wheel|ppf|performance|services?|contact|collision|paint',p.path,re.I)
        and not re.search('login|token|delete|unsubscribe|account|admin|checkout|reset',p.path,re.I)):
     info['service_page']=urlunsplit(('https',p.hostname,p.path,'',''));break
   except ValueError:continue
 return info

def record_reply(agent,r,v):
 key=r['kind']+':'+r['id']
 with agent.db:
  with agent.db.cursor(cursor_factory=RealDictCursor) as q:
   q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',(key,))
   table='applications' if r['kind']=='application' else 'directory_claims'
   q.execute('SELECT * FROM '+table+' WHERE id=%s FOR UPDATE',(r['id'],));fresh=q.fetchone()
   if not fresh or fresh['status'] not in ('pending','needs_information') or fresh['email']!=r['email']:return False
   q.execute('SELECT * FROM directory_action_assignments WHERE task_key=%s FOR UPDATE',(key,));x=q.fetchone()
   q.execute('SELECT * FROM directory_automation_cases WHERE task_key=%s FOR UPDATE',(key,));c=q.fetchone()
   if not c or c['owner_name']!=ACTOR or (x and (x['actor']!=ACTOR or x['assigned_to'])) or fresh['reviewer'] not in ('',ACTOR):return False
   old=c['evidence'].get('reply') or {}
   if old and (old['at'],old['comment'])>=(v['at'],v['comment']):return False
   wake=(r['kind']=='application' and not c['paused'])
   if wake:
    q.execute("""UPDATE directory_notifications SET state='expired',updated_at=NOW(),last_error='Matched business reply'
     WHERE kind='application' AND record_id=%s AND outcome IN ('application_reminder','application_final') AND state IN ('pending','retry')""",(r['id'],))
   step='Review B2B ticket #'+str(v['ticket'])+'. '+('Verify public evidence before deciding.' if wake else 'Independent verification is still required. Existing access holds remain in force.')
   if r['kind']=='claim' and c['state']=='awaiting_business_confirmation':
    step='Review B2B ticket #'+str(v['ticket'])+'. Await private business contact confirmation. This reply does not approve access.'
   q.execute("""UPDATE directory_automation_cases SET zendesk_ticket_id=%s,evidence=(evidence-'followup')||%s,
     next_step=%s,next_check_at=CASE WHEN %s THEN NOW()-INTERVAL '1 minute' ELSE next_check_at END,updated_at=NOW() WHERE task_key=%s""",
     (v['ticket'],Json({'reply':v}),step,wake,key))
   q.execute("""INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data)
    VALUES(%s,%s,%s,'support_reply_linked',%s,%s)""",(r['kind'],r['id'],ACTOR,step,Json({k:v[k] for k in ('ticket','comment','at')})))
   return True

def sync(agent,seed=None):
 def get(path,**params):
  if time.monotonic()>deadline:raise TimeoutError('B2B sync budget')
  r=agent.zd('GET',path,params=params,allow_redirects=False,timeout=12)
  if r.status_code!=200:raise RuntimeError('support_unavailable')
  return r.json()
 opened=agent.query("""SELECT 'application' kind,id,application_id ref,email,website,submitted_at FROM applications
  WHERE status IN ('pending','needs_information') UNION ALL SELECT 'claim',id,'CLM-'||upper(left(id,8)),email,''::text,submitted_at
  FROM directory_claims WHERE status IN ('pending','needs_information')""")
 tickets={};started=now();deadline=time.monotonic()+110
 if seed is not None:
  for tid in seed:
   if not isinstance(tid,int):raise ValueError('invalid ticket id')
   tickets[tid]=get('tickets/%d.json'%tid)['ticket']
 elif opened:
  # Incremental search with overlap for delayed indexing. Search only in
  # the B2B queue and use returned metadata to select candidate cases.
  old=agent.query("SELECT checked_at FROM directory_operation_runs WHERE name='installer-support-sync'")
  since=(old[0]['checked_at'] if old else started)-timedelta(hours=25)
  for address in (SUPPORT,'b2bsupport@vicrez.com'):
   for page in range(1,6):
    result=get('search.json',query='type:ticket recipient:'+address+' updated>='+since.date().isoformat(),per_page=100,page=page,sort_by='updated_at',sort_order='desc')
    for t in result['results']:
     if utc(t['updated_at'])>=since:tickets[t['id']]=t
    if not result.get('next_page') or (result['results'] and utc(result['results'][-1]['updated_at'])<since):break
   else:raise RuntimeError('support_search_incomplete')
 linked=0;pending=[]
 for t in tickets.values():
  refs={x.upper() for x in REF.findall((t.get('subject') or '')+' '+(t.get('description') or ''))}
  matching=[r for r in opened if reference_match(r,refs)]
  if len(matching)!=1 or not t.get('requester_id'):continue
  rec=matching[0]
  user=get('users/%d.json'%t['requester_id'])['user']
  comments=get('tickets/%d/comments.json'%t['id'],sort_order='desc',per_page=100)['comments']
  proof=matched_reply(rec,t,user,comments)
  if proof:
   pending.append(rec['ref'])
   if agent.live and record_reply(agent,rec,proof):linked+=1
 if agent.live and seed is None:
  agent.query("""INSERT INTO directory_operation_runs(name,checked_at,ok,details) VALUES('installer-support-sync',%s,true,%s)
  ON CONFLICT(name) DO UPDATE SET checked_at=EXCLUDED.checked_at,ok=true,details=EXCLUDED.details""",(started,Json({'matches':len(pending),'linked':linked})))
 return {'matches':len(pending),'linked':linked,'references':pending}

def next_review(q,a,fp,d,case,peers):
 q.execute("""SELECT input_fingerprint,decision,created_at FROM directory_automation_reviews
 WHERE application_id=%s ORDER BY created_at DESC LIMIT 2""",(a['id'],))
 history=q.fetchall()
 same=len(history)==2 and all(x['input_fingerprint']==fp and x['decision']['status']=='needs_information' for x in history)
 q.execute("""SELECT EXISTS (SELECT 1 FROM directory_notifications WHERE lower(recipient)=lower(%s)
  AND state IN ('not_delivered','held','uncertain','failed')) failed""",(a['email'],))
 failed=q.fetchone()['failed']
 delay=7 if same or failed or peers else 1
 due=now()+timedelta(days=delay)
 staff=delay>1
 if d['status']!='needs_information':return 'Review complete. Check notification history for delivery.',due,False
 reason='Check '+(', '.join(k.replace('_',' ') for k in d.get('missing',[]) if k!='ai_evidence_review') or 'the cited public evidence and any contradictory claims')+'.'
 if failed:reason='Delivery on hold. Verify a business contact independently. '+reason
 if peers:reason='Compare related forms '+', '.join(p['application_id'] for p in peers[:4])+'. '+reason
 ticket=(case or {}).get('zendesk_ticket_id')
 if ticket:reason='B2B reply #'+str(ticket)+'. '+reason
 if staff:reason='Staff review needed. '+reason+' Recheck in seven days or when information changes.'
 else:reason+=' Recheck in one day or when information changes.'
 return reason,due,staff

def summary(agent):
 counts=agent.query("""SELECT
 count(*) FILTER(WHERE status='approved' AND reviewed_at>=date_trunc('day',NOW())-interval '1 day' AND reviewed_at<date_trunc('day',NOW())) approved,
 count(*) FILTER(WHERE status='rejected' AND reviewed_at>=date_trunc('day',NOW())-interval '1 day' AND reviewed_at<date_trunc('day',NOW())) rejected,
 count(*) FILTER(WHERE status IN ('pending','needs_information')) open,
 count(*) FILTER(WHERE status IN ('pending','needs_information') AND c.state='staff_attention') staff,
 (SELECT count(*) FROM directory_claims WHERE status IN ('pending','needs_information')) claims,
 (SELECT count(*) FROM directory_automation_cases a JOIN directory_claims d ON d.id=a.record_id AND a.kind='claim'
  JOIN directory_action_assignments x ON a.task_key=x.task_key WHERE d.status IN ('pending','needs_information') AND a.paused AND x.due_at<NOW()) overdue,
 (SELECT count(*) FROM directory_notifications n JOIN applications b ON b.id=n.record_id WHERE n.kind='application' AND b.status IN ('pending','needs_information') AND n.state IN ('not_delivered','failed','held','uncertain')) delivery_flags
 FROM applications b LEFT JOIN directory_automation_cases c ON c.task_key='application:'||b.id""")[0]
 prev=(now().date()-timedelta(days=1)).isoformat()
 run=agent.query("SELECT checked_at,ok FROM directory_operation_runs WHERE name='verification-watchdog'")
 counts['watchdog_late']=not run or not run[0]['ok'] or run[0]['checked_at']<now()-timedelta(minutes=30)
 counts['period']=prev
 if agent.live:
  agent.query("""INSERT INTO directory_operation_runs(name,ok,details) VALUES('installer-decisions',%s,%s)
   ON CONFLICT(name) DO UPDATE SET checked_at=NOW(),ok=EXCLUDED.ok,details=EXCLUDED.details""",(not counts['watchdog_late'],Json(counts)))
  # If the independent monitor misses three intervals, raise an alert via
  # the existing VPS-backed delivery path, once per outage and UTC date.
  if counts['watchdog_late']:
   day=now().date().isoformat()
   agent.query("""INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome,public_message)
    VALUES(%s,'staff',%s,'bd@vicrez.com',%s,'staff_alert',%s) ON CONFLICT(event_key) DO NOTHING""",
    ('installer-monitor-gap:'+day,day,'MONITOR-'+day,'The independent alert service is late or has a delivery exception. Check Operations and Vercel logs.'))
  if now().hour>=14:
   text=('Installer review for '+prev+' UTC. {approved} approved and {rejected} declined. Current queue has {open} open applications, {staff} escalations, {claims} ownership requests, {overdue} overdue holds and {delivery_flags} delivery exceptions. ').format(**counts)
   if counts['watchdog_late']:text+='Independent alert check needs attention. '
   agent.query("""INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome,public_message)
    VALUES(%s,'staff',%s,'bd@vicrez.com',%s,'installer_summary',%s) ON CONFLICT(event_key) DO NOTHING""",
    ('installer-summary:'+prev,prev,'INSTALLERS-'+prev,text+'https://installers.vicrez.com/admin/applications'))
 return counts

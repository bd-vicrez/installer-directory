#!/usr/bin/env python3
"""Autonomous installer review and inquiry coordination. Defaults to dry-run."""
import argparse, hashlib, json, os, re, sys, uuid
from datetime import datetime, timezone, timedelta
from pathlib import Path
from urllib.parse import urlsplit
import requests, psycopg2
from psycopg2.extras import RealDictCursor, Json
from rules import ACTOR, POLICY, fingerprint, phone, host, decide, group_inquiries, utc
from evidence import gather, EvidenceUnavailable
import contact_health
import followups
import handoff
import business_sources
import resolution
from rules import mobile
import claims

ROOT=Path(os.environ.get('INSTALLER_AGENT_HOME','/root/installer-operations/agent'))
def cfg_enabled(cfg):
 return cfg.get('application_followup_enabled') is True
def safe_research_reason(error):
 # Never serialize request URLs, headers, credentials or arbitrary provider bodies.
 code=str(error)
 allowed={'geocoding_unavailable','ai_incomplete_response','ai_invalid_response','ai_quote_validation_failed','ai_insufficient_source_text'}
 if isinstance(error,EvidenceUnavailable) and (code in allowed or re.fullmatch(r'provider_http_[1-5][0-9]{2}',code)):return code
 return type(error).__name__

def now():return datetime.now(timezone.utc)
def atomic(path,data):
 path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
 tmp=path.with_suffix('.tmp');tmp.write_text(json.dumps(data,indent=2,default=str));tmp.chmod(0o600);os.replace(tmp,path)
def connect(cfg):
 # Session advisory locks require a direct connection, not Neon transaction pooling.
 hostname=urlsplit(cfg['database_url']).hostname
 if hostname and hostname.endswith('.neon.tech'):hostname=hostname.replace('-pooler.','.')
 return psycopg2.connect(cfg['database_url'],host=hostname,sslmode='verify-full',sslrootcert='/etc/ssl/certs/ca-certificates.crt',connect_timeout=15,options='-c statement_timeout=30000 -c lock_timeout=10000')
def duplicate_rows(q,a):
 q.execute("""SELECT id,business_name,slug,phone,website,street_address,city,state,zip_code FROM installers WHERE status='active' AND
 ((right(regexp_replace(phone,'[^0-9]','','g'),10)=%s AND length(%s)=10) OR
 (lower(city)=lower(%s) AND state=%s))""",(phone(a['phone']),phone(a['phone']),a['city'],a['state']))
 return resolution.duplicate_candidates(a,[dict(x) for x in q.fetchall()])
def public_decision(d):
 if d['status']=='approved':
  labels={'ppf':'paint protection film','vinyl-wrap':'vinyl wraps','wheels-tires':'wheels and tires','paint-bodywork':'paint and bodywork','body-kits':'body kits','window-tint':'window tint','performance':'performance'}
  names=lambda keys:', '.join(labels.get(k,k) for k in keys)
  text='We approved your '+('mobile service area' if d.get('mobile_service') else 'shop')+' listing for '+names(d['approved_capabilities'])+'.'
  if d.get('held_capabilities'):text+=' We held '+names(d['held_capabilities'])+'. Reply with your service pages and reference to request review.'
  return text+' Owner access and quote routing require separate verification.'
 if d['reason']=='outside_installer_scope':return 'The supplied website describes an assessment platform. We could not verify an automotive installation business. Reply with your reference and official installation service page to request a new review.'
 if d['reason']=='related_application':return 'We found another application for this location. Staff will compare both records. You do not need to submit another form.'
 if d['reason']=='already_listed':return 'Your business already has a listing: https://installers.vicrez.com/installer/'+d['duplicate']['slug']+'. We have closed this duplicate application. Use the listing correction or claim option on that page if information needs updating.'
 if d['reason']=='possible_duplicate':return 'We found a possible existing listing. Please reply with this application reference and confirm whether this is a new location or a correction to an existing business listing.'
 if d.get('mobile_service'):return 'Please confirm your service city and provide an official page showing your mobile installation services and business contact. Do not send a private street address.'
 missing=set(d.get('missing',[]));parts=[]
 if missing & {'public_business_address','google_address_match','geocoded_full_address','ai_evidence_review'}:parts.append('confirm a public shop address or choose mobile service on your private status page')
 if missing & {'business_name_on_website','business_phone_on_website','google_business_match','google_phone_match','google_website_match'}:parts.append('send an official business website or business-profile link showing the current name and phone')
 if missing & {'services_on_website','ai_evidence_review'}:parts.append('confirm the installation services you currently offer, with a service-page link')
 return ('Please reply with this application reference and '+('; '.join(parts) or 'provide current business details so we can finish verification')+'.')[:500]

class Agent:
 def __init__(self,cfg,live=False):
  self.cfg=cfg;self.live=live;self.db=connect(cfg)
  self.report={'started_at':now().isoformat(),'mode':'live' if live else 'dry_run','policy':POLICY,'owner':ACTOR,'escalation_owner':cfg['owner_name'],'applications':[],'claims':[],'inquiries':[],'messages':[],'errors':[]}
 def query(self,sql,args=()):
  with self.db:
   with self.db.cursor(cursor_factory=RealDictCursor) as q:q.execute(sql,args);return [dict(r) for r in q.fetchall()] if q.description else []
 def rfq(self,path,body=None,allow_conflict=False):
  r=requests.request('POST' if body is not None else 'GET','https://ai.vicrez.com/internal/directory-rfq/'+path,headers={'Authorization':'Bearer '+self.cfg['rfq_secret']},json=body,timeout=30)
  if allow_conflict and r.status_code in (403,404,409,410):return None
  if not r.ok:raise RuntimeError('inquiry_service_http_'+str(r.status_code))
  return r.json()
 def zd(self,method,path,**kw):
  r=requests.request(method,'https://'+self.cfg['zendesk_subdomain']+'.zendesk.com/api/v2/'+path,auth=(self.cfg['zendesk_email']+'/token',self.cfg['zendesk_token']),timeout=kw.pop('timeout',40),**kw)
  return r
 def case(self,key):
  rows=self.query('SELECT * FROM directory_automation_cases WHERE task_key=%s',(key,));return rows[0] if rows else None
 def human_owned(self,key):
  a=self.query('SELECT actor,assigned_to FROM directory_action_assignments WHERE task_key=%s',(key,))
  return bool(a and (a[0]['actor']!=ACTOR or a[0]['assigned_to']))
 def save_case(self,q,kind,rid,state,step,due,fp='',ev=None,ticket=None,paused=False):
  key=kind+':'+str(rid)
  q.execute("""INSERT INTO directory_automation_cases(task_key,kind,record_id,owner_name,escalation_owner,state,next_step,next_check_at,fingerprint,evidence,zendesk_ticket_id,paused)
   VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(task_key) DO UPDATE SET state=EXCLUDED.state,next_step=EXCLUDED.next_step,next_check_at=EXCLUDED.next_check_at,fingerprint=EXCLUDED.fingerprint,evidence=(CASE WHEN directory_automation_cases.evidence?'reply' THEN jsonb_build_object('reply',directory_automation_cases.evidence->'reply') ELSE '{}'::jsonb END)||EXCLUDED.evidence,zendesk_ticket_id=COALESCE(EXCLUDED.zendesk_ticket_id,directory_automation_cases.zendesk_ticket_id),paused=EXCLUDED.paused,escalation_owner=EXCLUDED.escalation_owner,updated_at=NOW()""",
   (key,kind,str(rid),ACTOR,self.cfg['owner_name'],state,step,due,fp,Json(ev or {}),ticket,paused))
 def assign(self,q,kind,rid,step,due,workflow='waiting'):
  key=kind+':'+str(rid);note=(f'Automated owner: {ACTOR}. Staff escalation owner: {self.cfg["owner_name"]} ({self.cfg["owner_email"]}). Next step: '+step)[:1500]
  q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',(key,))
  q.execute('SELECT * FROM directory_action_assignments WHERE task_key=%s FOR UPDATE',(key,));prior=q.fetchone()
  if prior and (prior['actor']!=ACTOR or prior['assigned_to']):return False
  if prior and prior['note']==note and (kind!='application' or prior['due_at']==due):return True
  q.execute("""INSERT INTO directory_action_assignments(task_key,kind,record_id,due_at,workflow,note,actor) VALUES(%s,%s,%s,%s,%s,%s,%s)
   ON CONFLICT(task_key) DO UPDATE SET due_at=EXCLUDED.due_at,workflow=EXCLUDED.workflow,note=EXCLUDED.note,actor=EXCLUDED.actor,version=directory_action_assignments.version+1,updated_at=NOW()""",(key,kind,str(rid),due,workflow,note,ACTOR))
  q.execute("INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data) VALUES('action-task',%s,%s,'automation-assignment',%s,%s)",(key,ACTOR,note,Json({'owner':ACTOR,'escalation_owner':self.cfg['owner_name'],'next_step':step,'due_at':str(due)})))
  return True
 def applications(self):
  apps=self.query("""SELECT a.* FROM applications a LEFT JOIN directory_automation_cases c ON c.task_key='application:'||a.id
   LEFT JOIN directory_action_assignments x ON x.task_key='application:'||a.id
   WHERE a.status IN ('pending','needs_information') AND (a.reviewer='' OR a.reviewer=%s)
    AND (x.actor IS NULL OR x.actor=%s) AND x.assigned_to IS NULL AND NOT COALESCE(c.paused,false)
   ORDER BY (c.task_key IS NULL) DESC,
    ((a.details->'applicant_update'->>'submitted_at' IS NOT NULL AND
       a.details->'applicant_update'->>'submitted_at' IS DISTINCT FROM c.evidence->>'checked_update') OR
     (c.next_check_at<=NOW() AND c.evidence->'reply'->>'comment' IS DISTINCT FROM c.evidence->>'checked_reply')) DESC NULLS LAST,
    (c.next_check_at<=NOW()) DESC,c.next_check_at NULLS FIRST,a.submitted_at LIMIT 500""",(ACTOR,ACTOR))
  used=self.query("SELECT count(*) AS n FROM directory_automation_attempts WHERE created_at>=date_trunc('day',NOW())")[0]['n'];reviewed=0
  for a in apps:
   key='application:'+a['id'];prior=self.case(key);fp=fingerprint(a)
   if self.human_owned(key) or (a['reviewer'] and a['reviewer']!=ACTOR) or (prior and (prior['paused'] or prior['owner_name']!=ACTOR)):continue
   if prior and prior['fingerprint']==fp and prior['next_check_at']>now():continue
   reply=((prior or {}).get('evidence') or {}).get('reply') or {}
   a['_support_page']=reply.get('service_page') or (a.get('details') or {}).get('installation_evidence')
   a['_reply_version']=reply.get('comment')
   if reviewed>=max(1,(self.cfg['max_applications_per_run']+1)//2):break
   if prior and prior['fingerprint']==fp and prior['state']=='staff_attention' and not reply:
    if followups.social(a) or prior['evidence'].get('followup'):continue
   limit=self.cfg['max_ai_reviews_per_day']
   is_retry=prior and prior['fingerprint']==fp and prior['state']!='recovery_requested' and (not reply or reply.get('comment')==prior['evidence'].get('checked_reply'))
   if used>=limit:break
   if is_retry and used>=limit-limit//5:continue
   with self.db:
    with self.db.cursor(cursor_factory=RealDictCursor) as q:
     dupes=duplicate_rows(q,a);peers=resolution.siblings(q,a)
   reviewed+=1
   try:
    older=resolution.older_copy(a,peers)
    if dupes or older:
     ev={'checked_at':now().isoformat(),'duplicates':dupes}
    else:
     used+=1
     if self.live:self.query('INSERT INTO directory_automation_attempts(application_id) VALUES(%s)',(a['id'],))
     ev=gather(a,self.cfg)
    decision=resolution.evaluate(a,ev,dupes,peers)
    public=followups.guidance(a,decision) if decision['reason']=='evidence_incomplete' else public_decision(decision)
    if a['status']==decision['status']=='needs_information' and a.get('public_message'):public=a['public_message']
    item={'reference':a['application_id'],'business':a['business_name'],'decision':decision,'public_message':public}
    if self.live:item['result']=self.commit_application(a,fp,ev,decision)
    self.report['applications'].append(item)
   except Exception as e:
    self.db.rollback();err='research_unavailable' if isinstance(e,(EvidenceUnavailable,requests.RequestException)) else type(e).__name__
    reason=safe_research_reason(e)
    self.report['errors'].append({'application':a['application_id'],'error':err,'reason':reason})
    if self.live:
     with self.db:
      with self.db.cursor(cursor_factory=RealDictCursor) as q:
       q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',(key,))
       q.execute('SELECT * FROM applications WHERE id=%s FOR UPDATE',(a['id'],));fresh=q.fetchone()
       q.execute('SELECT * FROM directory_action_assignments WHERE task_key=%s FOR UPDATE',(key,));assigned=q.fetchone()
       q.execute('SELECT * FROM directory_automation_cases WHERE task_key=%s FOR UPDATE',(key,));case=q.fetchone()
       if not fresh or fingerprint(fresh)!=fp or fresh['status']!=a['status'] or (fresh['reviewer'] and fresh['reviewer']!=ACTOR) or (assigned and (assigned['actor']!=ACTOR or assigned['assigned_to'])) or (case and (case['paused'] or case['owner_name']!=ACTOR)):continue
       if a['_reply_version']!=(((case or {}).get('evidence') or {}).get('reply') or {}).get('comment'):continue
       step='Business verification could not finish because an evidence source was unavailable. Retry in one hour.'
       retry=now()+timedelta(hours=1)
       if case and case['state']=='staff_attention' and case['fingerprint']==fp:
        # A temporary outage must not hide a staff task or move its deadline.
        q.execute("""UPDATE directory_automation_cases SET next_check_at=%s,
         evidence=evidence||%s,updated_at=NOW() WHERE task_key=%s""",(retry,Json({'research_failure':{'error':err,'reason':reason}}),key))
        continue
       self.save_case(q,'application',a['id'],'retry',step,retry,fp,{'error':err,'reason':reason})
       self.assign(q,'application',a['id'],step,retry)
 def commit_application(self,a,fp,ev,d):
  with self.db:
   with self.db.cursor(cursor_factory=RealDictCursor) as q:
    q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',('application:'+a['id'],))
    q.execute('SELECT * FROM applications WHERE id=%s FOR UPDATE',(a['id'],));fresh=q.fetchone()
    if not fresh or fresh['status']!=a['status'] or fingerprint(fresh)!=fp or (fresh['reviewer'] and fresh['reviewer']!=ACTOR):return 'changed_during_review'
    # Block concurrent listing inserts while rechecking identity and inserting.
    q.execute('LOCK TABLE installers IN SHARE ROW EXCLUSIVE MODE')
    peers=resolution.siblings(q,fresh)
    d=resolution.evaluate(fresh,ev,duplicate_rows(q,fresh),peers)
    message=public_decision(d)
    if d['status']=='needs_information' and d['reason']=='evidence_incomplete':
     message=followups.guidance(fresh,d)
    # Don't re-mail changing internal check lists to a waiting shop.
    if fresh['status']==d['status']=='needs_information' and fresh.get('public_message'):
     message=fresh['public_message']
    q.execute('SELECT * FROM directory_action_assignments WHERE task_key=%s FOR UPDATE',('application:'+a['id'],));assignment=q.fetchone()
    if assignment and (assignment['actor']!=ACTOR or assignment['assigned_to']):return 'human_took_ownership'
    q.execute('SELECT * FROM directory_automation_cases WHERE task_key=%s FOR UPDATE',('application:'+a['id'],));case=q.fetchone()
    if case and (case['paused'] or case['owner_name']!=ACTOR):return 'automation_paused'
    if fresh.get('installer_id'):return 'existing_installer_link'
    if '_reply_version' in a and a['_reply_version']!=(((case or {}).get('evidence') or {}).get('reply') or {}).get('comment'):return 'new_support_reply'
    if d['status']=='approved' and not ev.get('pages'):return 'empty_evidence'
    if ev.get('checked_at') and not -60<=(now()-utc(ev['checked_at'])).total_seconds()<86400:return 'stale_evidence'
    q.execute('INSERT INTO directory_automation_reviews(application_id,input_fingerprint,decision,evidence) VALUES(%s,%s,%s,%s) RETURNING id',(a['id'],fp,Json(d),Json(ev)));review_id=str(q.fetchone()['id'])
    note=(f'{ACTOR}; policy {POLICY}; decision {d["reason"]}. Evidence review {review_id}. '+('Missing: '+', '.join(d.get('missing',[]))+'. ' if d.get('missing') else '')+'Sources: '+'; '.join(p['url'] for p in ev.get('pages',[]))+('. '+ev.get('place',{}).get('googleMapsUri','') if ev.get('place') else ''))[:1500]
    installer_id=fresh.get('installer_id');slug=None
    if d['status']=='approved':
     loc={'mobile_service':True,'city':fresh['city'],'state':fresh['state'],'source':'Verified service area','lat':None,'lng':None} if mobile(fresh) else ev['location'];installer_id=str(uuid.uuid4());slug=re.sub('[^a-z0-9]+','-','-'.join([a['business_name'],a['city'],a['state']]).lower()).strip('-')+'-'+installer_id[:8]
     # Public identity does not prove the applicant controls a business inbox.
     # Inquiry activation remains in the existing verified-contact/owner workflow.
     routing=False
     q.execute("""INSERT INTO installers(id,legacy_id,business_name,slug,street_address,city,state,zip_code,phone,email,website,install_capabilities,source,status,date_added,updated_at,lat,lng,location_evidence,routing_email,quote_routing_enabled,quote_routing_basis,service_source,shop_type)
      VALUES(%s,nextval('directory_installer_number')::text,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'[Installer Application]','active',NOW()::text,NOW(),%s,%s,%s,%s,%s,%s,%s,%s)""",
      (installer_id,fresh['business_name'],slug,'' if mobile(fresh) else fresh['street_address'].strip(' ,'),fresh['city'],fresh['state'],'' if mobile(fresh) else fresh['zip_code'],fresh['phone'],fresh['email'],fresh['website'],d['approved_capabilities'],loc['lat'],loc['lng'],Json(loc),None,routing,None,'Application; AI review of public business identity and advertised services','Mobile service area' if mobile(fresh) else ''))
    changed=fresh['status']!=d['status'] or fresh['public_message']!=message
    q.execute("""UPDATE applications SET status=%s,reviewer=%s,review_note=%s,public_message=%s,reviewed_at=CASE WHEN %s THEN NOW() ELSE reviewed_at END,installer_id=%s,location_evidence=COALESCE(%s,location_evidence),location_confirmed_at=CASE WHEN %s='approved' THEN NOW() ELSE location_confirmed_at END WHERE id=%s""",
     (d['status'],ACTOR,note,message,changed,installer_id,Json(ev['location']) if ev.get('location') else None,d['status'],a['id']))
    q.execute("INSERT INTO directory_review_audit(kind,record_id,actor,action,note,before_data,after_data) VALUES('application',%s,%s,%s,%s,%s,%s)",(a['id'],ACTOR,d['status'],note,Json({'status':fresh['status'],'installer_id':fresh['installer_id']}),Json({'status':d['status'],'installer_id':installer_id,'slug':slug,'evidence_review_id':review_id,'public_message':message})))
    if changed:
     q.execute("""UPDATE directory_notifications n SET state='held',last_error='Prior delivery failure. Review the existing hold before further contact.',updated_at=NOW()
      WHERE n.kind='application' AND n.record_id=%s AND n.state='pending' AND n.outcome=%s
       AND EXISTS(SELECT 1 FROM directory_notifications p WHERE lower(p.recipient)=lower(n.recipient)
        AND p.state IN ('failed','not_delivered','uncertain','held'))""",(a['id'],d['status']))
    step,due,staff=resolution.next_review(q,fresh,fp,d,case,peers)
    info={'review_id':review_id,'decision':d,'related':[x['application_id'] for x in peers]}
    info['checked_update']=((fresh.get('details') or {}).get('applicant_update') or {}).get('submitted_at')
    prior_evidence=(case or {}).get('evidence') or {}
    info['checked_reply']=(prior_evidence.get('reply') or {}).get('comment')
    # Carry operator findings only on the same submission. They are private
    # context for staff and never feed the evidence checks or public message.
    if d['status']=='needs_information' and d['reason']=='evidence_incomplete' and followups.social(fresh):
     staff=True
     step='Verify the shop via an independently sourced business number. Check the public profile, service location and completed installation work. Record the evidence before deciding.'
    if (d['status']=='needs_information' and d['reason']=='evidence_incomplete' and prior_evidence.get('followup')
        and case['fingerprint']==fp and not prior_evidence.get('reply')):
     info['followup']=prior_evidence['followup']
    review=prior_evidence.get('independent_review')
    if (staff and isinstance(review,dict) and review.get('fingerprint')==fp
        and isinstance(review.get('summary'),str) and review['summary'].strip()):
     info['independent_review']=review
     step=review['summary'][:900]+' '+step
    self.save_case(q,'application',a['id'],'staff_attention' if staff else d['status'],step,due,fp,info)
    if d['status']=='needs_information':
     deadline=now()+timedelta(days=2) if staff else due
     if staff and assignment and case and case['state']=='staff_attention' and assignment['due_at']:deadline=min(deadline,assignment['due_at'])
     self.assign(q,'application',a['id'],step,deadline,'open' if staff else 'waiting')
    return {'status':d['status'],'installer_id':installer_id,'slug':slug,'notification_changed':changed}
 def current_requests(self):
  data=self.rfq('requests');rows=data['requests'];index={r['submission_id']:r for r in rows}
  actions=self.rfq('action-items')
  if actions.get('limited'):raise RuntimeError('inquiry_inventory_limit')
  # The public admin API returns the newest 50; retrieve older active work explicitly.
  for item in actions.get('items',[]):
   sid=item['submission_id']
   if sid not in index:
    selected=self.rfq('requests?id='+str(sid))['requests']
    if len(selected)!=1:raise RuntimeError('inquiry_inventory_incomplete')
    index[sid]=selected[0]
  return list(index.values()),data.get('worker_recent') is True
 def reminder(self,row,delivery):
  if not delivery.get('unanswered_over_48h'):return False
  checked=self.rfq('reminder-check',{'job_id':delivery['job_id']},allow_conflict=True)
  if checked is None:return False
  if not self.live:return True
  with self.db:
   with self.db.cursor(cursor_factory=RealDictCursor) as q:
    q.execute('SELECT pg_advisory_xact_lock(19312,hashtext(%s))',(str(row['submission_id']),))
    q.execute('SELECT state,actor FROM directory_inquiry_followup WHERE submission_id=%s FOR SHARE',(row['submission_id'],));f=q.fetchone()
    if f and (f['state'] in ['booked','declined'] or f['actor']!=ACTOR):return False
    q.execute("""INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome) VALUES(%s,'inquiry-reminder',%s,%s,%s,'inquiry_reminder') ON CONFLICT(event_key) DO NOTHING RETURNING id""",('inquiry-reminder:'+delivery['job_id'],delivery['job_id'],checked['recipient'],checked['reference']))
    inserted=q.fetchone()
    if inserted:q.execute("INSERT INTO directory_review_audit(kind,record_id,actor,action,note) VALUES('inquiry',%s,%s,'reminder_queued','Automatic single reminder after 48 hours; delivery worker will recheck recipient, response and request state')",(str(row['submission_id']),ACTOR))
    return bool(inserted)
 def ticket_human_reply(self,tid):
  r=self.zd('GET','tickets/'+str(tid)+'.json')
  if not r.ok:raise RuntimeError('ticket_status_unavailable')
  t=r.json()['ticket']
  if t['status'] in ['solved','closed'] or t['assignee_id']!=self.cfg['owner_zendesk_id']:return True
  r=self.zd('GET','tickets/'+str(tid)+'/comments.json')
  if not r.ok:raise RuntimeError('ticket_comments_unavailable')
  data=r.json()
  if data.get('next_page'):return True
  return any('Vicrez Installer Assistant (automated)' not in c.get('plain_body',c.get('body','')) for c in data.get('comments',[]))
 def inquiries(self):
  rows,worker_ok=self.current_requests();followups={int(r['submission_id']):r for r in self.query('SELECT * FROM directory_inquiry_followup')}
  for group in group_inquiries(rows):
   active=[]
   for r in group['rows']:
    sid=r['submission_id'];key='inquiry:'+str(sid);f=followups.get(sid);c=self.case(key)
    if r.get('customer_action',{}).get('state') in ['closed','withdrawn'] or (f and f['state'] in ['booked','declined']):continue
    if self.human_owned(key) or (f and f['actor']!=ACTOR) or (c and (c['paused'] or c.get('evidence',{}).get('monitor_handoff'))):continue
    active.append(r)
   if not active:continue
   held=[r for r in active if r.get('intake_review',{}).get('state') not in ('verified','released')]
   if held:
    step='Intake verification or consent needs staff review. No automated customer messages, shop messages or reminders are permitted. Review evidence in the inquiry dashboard before releasing a directory request; legacy requests need a new customer form.'
    self.report['inquiries'].append({'references':['VZ-'+str(r['submission_id']) for r in active],'state':'staff_attention','next_step':step,'reminders_queued':0,'customer_update':'held'})
    if self.live:
     with self.db:
      with self.db.cursor(cursor_factory=RealDictCursor) as q:
       for r in active:
        self.save_case(q,'inquiry',r['submission_id'],'staff_attention',step,now()+timedelta(hours=24),ev={'intake_review':r.get('intake_review',{})})
        self.assign(q,'inquiry',r['submission_id'],step,now()+timedelta(hours=24))
    continue
   # A skipped human or delivery-monitor task must never become the group's ticket key.
   first=active[0];sid=first['submission_id'];ids=[r['submission_id'] for r in active];key='inquiry:'+str(sid);prior=self.case(key)
   ticket=prior.get('zendesk_ticket_id') if prior else None
   human=bool(ticket and self.ticket_human_reply(ticket))
   responses=[d for r in active for d in r['deliveries'] if d.get('response_state')]
   alternative=any(r.get('customer_action',{}).get('state')=='alternative_requested' for r in active)
   unmatched=any(r.get('routing_state') in ('needs_review','failed') or not r['deliveries'] for r in active)
   delivery_review=any(d.get('delivery_unconfirmed_over_1h') or d.get('state') in ('failed','cancelled','held') for r in active for d in r['deliveries'])
   age=(now()-min(utc(r['created_at']) for r in active)).total_seconds()/3600
   reminders=0
   if worker_ok and not human and not alternative and not unmatched and not delivery_review:
    for r in active:
     for delivery in r['deliveries']:reminders+=int(self.reminder(r,delivery))
   missing_links=any(not d.get('response_link_expires_at') for r in active for d in r['deliveries'])
   step=('A customer or staff member replied, closed, or reassigned the support ticket; '+self.cfg['owner_name']+' must handle the reply.' if human else
    'Notification delivery is unconfirmed or failed. '+self.cfg['owner_name']+' must check provider delivery and suppression evidence; do not resend accepted notifications blindly.' if delivery_review else
    'No eligible shop delivery exists for at least one request. '+self.cfg['owner_name']+' must confirm the project/service and review a permitted shop match; do not describe this as waiting for a shop response.' if unmatched else
    'Review the shop response and coordinate the next customer step; no appointment has been confirmed.' if responses else
    'Customer requested another shop. '+self.cfg['owner_name']+' must review the request and consent before any additional sharing.' if alternative else
    'Confirm the outcome directly with the customer; older shop notifications do not have response links.' if missing_links else
    'Await shop response; the agent checks once daily and sends one eligible reminder after 48 hours.')
   if age>=72 and not human:step+=' Escalated to '+self.cfg['owner_name']+' because more than 72 hours have elapsed.'
   state='staff_attention' if human or unmatched or delivery_review or responses or alternative or age>=72 else 'monitoring'
   stage='delivery_review' if delivery_review else 'routing_review' if unmatched else 'shop_response' if responses else 'alternative' if alternative else 'waiting_72h' if age>=72 else 'initial'
   message_key='installer-inquiry-v1:'+str(sid)+':'+stage
   existing=self.query('SELECT state,ticket_id FROM directory_automation_messages WHERE event_key=%s',(message_key,))
   if not existing and not human and worker_ok:
    refs=', '.join('VZ-'+str(i) for i in ids)
    body=self.customer_message(refs,stage,missing_links)
    if self.live:
     self.query("INSERT INTO directory_automation_messages(event_key,kind,record_ids,recipient,subject,body,ticket_id) VALUES(%s,'inquiry',%s,%s,%s,%s,%s) ON CONFLICT(event_key) DO NOTHING",(message_key,Json(ids),first['email'].strip().lower(),'Your Vicrez installation inquiry - '+refs,body,ticket))
   result={'references':['VZ-'+str(i) for i in ids],'state':state,'next_step':step,'reminders_queued':reminders,'customer_update':existing[0]['state'] if existing else 'queued' if worker_ok and not human else 'held'}
   self.report['inquiries'].append(result)
   if self.live:
    with self.db:
     with self.db.cursor(cursor_factory=RealDictCursor) as q:
      for r in active:
       i=r['submission_id'];due=now()+timedelta(hours=24) if state=='staff_attention' else max(now()+timedelta(hours=24),utc(r['created_at'])+timedelta(hours=48))
       self.save_case(q,'inquiry',i,state,step,now()+timedelta(hours=24),ev={'group':ids,'worker_recent':worker_ok,'reminders_queued':reminders},ticket=ticket,paused=human)
       self.assign(q,'inquiry',i,step,due)
       q.execute('SELECT pg_advisory_xact_lock(19312,hashtext(%s))',(str(i),))
       q.execute('SELECT * FROM directory_inquiry_followup WHERE submission_id=%s FOR UPDATE',(i,));old=q.fetchone()
       if old and old['actor']!=ACTOR:continue
       public_status=self.inquiry_public_status(r)
       if not old:
        q.execute("INSERT INTO directory_inquiry_followup(submission_id,state,note,actor,next_followup_at,public_message) VALUES(%s,'new',%s,%s,%s,%s)",(i,step,ACTOR,due,public_status))
        q.execute("INSERT INTO directory_review_audit(kind,record_id,actor,action,note) VALUES('inquiry',%s,%s,'automated_review',%s)",(str(i),ACTOR,step))
       elif old['note']!=step or old.get('public_message')!=public_status:
        q.execute("UPDATE directory_inquiry_followup SET note=%s,next_followup_at=%s,public_message=%s,updated_at=NOW() WHERE submission_id=%s AND actor=%s",(step,due,public_status,i,ACTOR))
        q.execute("INSERT INTO directory_review_audit(kind,record_id,actor,action,note) VALUES('inquiry',%s,%s,'automated_followup',%s)",(str(i),ACTOR,step))
 def inquiry_public_status(self,row):
  if row.get('routing_state') in ('needs_review','failed') or not row.get('deliveries'):
   return 'Your inquiry is saved and needs staff review to find an eligible shop. No shop response, quote or appointment is confirmed.'
  if any(d.get('response_state') for d in row['deliveries']):
   return 'A shop response is recorded and needs staff review. No appointment is confirmed.'
  return 'Your inquiry is being monitored for a shop response. No appointment is confirmed.'
 def customer_message(self,refs,stage,legacy):
  text={'initial':'We have your installation inquiry and are checking for a response from the shop or shops selected for your request.',
   'delivery_review':'Your installation inquiry is saved. Notification delivery needs staff review, and we have not confirmed that the shop received the request. Our team will review the next step. No quote or appointment is confirmed.',
   'routing_review':'Your inquiry is saved, but at least one request could not be matched to an eligible shop. Our support team needs to review the requested service and available options. Please reply with the exact part or product link and the installation work you need. No shop response, quote or appointment is confirmed for the unmatched request.',
   'waiting_72h':'We are following up on your installation inquiry. We have not recorded a shop response in our system yet. The shop may have contacted you directly.',
   'shop_response':'A shop has responded to your installation inquiry. Our support team is reviewing the response and the next step. This does not confirm a quote or appointment.',
   'alternative':'We received your request for help finding another shop. Our support team will review the available options and your consent before sharing your request further.'}[stage]
  return ('Hello,\n\n'+text+'\n\nReference'+('s' if ',' in refs else '')+': '+refs+'\n\nPlease reply to this email if you have already heard from a shop, need help, or no longer need an installer. If you have a quote or appointment, please let us know so we can update your request.\n\nPricing, parts compatibility and appointment availability must be confirmed directly with the installer.\n\nVicrez Installer Assistant (automated)\nVicrez Installer Network\nhttps://installers.vicrez.com/')
 def dispatch(self):
  if not self.live:return
  # A crash after provider acceptance is ambiguous. Never automatically resend it.
  self.query("UPDATE directory_automation_messages SET state='uncertain',last_error='Process stopped during provider request; reconcile ticket before retrying' WHERE state='sending'")
  messages=self.query("SELECT * FROM directory_automation_messages WHERE state='pending' ORDER BY created_at LIMIT %s",(self.cfg['max_messages_per_run'],))
  for m in messages:
   ids=m['record_ids'];eligible=True
   for sid in ids:
    r=self.rfq('requests?id='+str(sid))['requests']
    if len(r)!=1 or r[0].get('intake_review',{}).get('state') not in ('verified','released'):eligible=False
    f=self.query('SELECT state,actor FROM directory_inquiry_followup WHERE submission_id=%s',(sid,))
    c=self.case('inquiry:'+str(sid))
    if len(r)!=1 or r[0]['email'].strip().lower()!=m['recipient'] or r[0].get('customer_action',{}).get('state') in ['closed','withdrawn'] or self.human_owned('inquiry:'+str(sid)) or (f and (f[0]['state'] in ['booked','declined'] or f[0]['actor']!=ACTOR)) or (c and c['paused']):eligible=False
    if len(r)==1 and m['event_key'].endswith(':waiting_72h') and any(d.get('response_state') for d in r[0].get('deliveries',[])):eligible=False
    if len(r)==1 and m['event_key'].endswith(':alternative') and r[0].get('customer_action',{}).get('state')!='alternative_requested':eligible=False
   if not eligible:
    self.query("UPDATE directory_automation_messages SET state='cancelled',last_error='Request closed or ownership changed before sending' WHERE event_key=%s",(m['event_key'],));continue
   try:self.send_message(m)
   except Exception as e:
    self.db.rollback();self.query("UPDATE directory_automation_messages SET state=CASE WHEN state='sending' THEN 'uncertain' ELSE 'held' END,last_error=%s WHERE event_key=%s",(type(e).__name__,m['event_key']))
    self.report['errors'].append({'message':m['event_key'],'error':type(e).__name__})
 def send_message(self,m):
  if not re.fullmatch(r'[^\s@<>]+@[^\s@<>]+\.[A-Za-z]{2,}',m['recipient']):raise ValueError('invalid_recipient')
  tid=m['ticket_id']
  if not tid:
   r=self.zd('GET','search.json',params={'query':'type:ticket external_id:'+m['event_key'],'per_page':100})
   if not r.ok or r.json().get('next_page'):raise RuntimeError('ticket_search_incomplete')
   hits=r.json().get('results',[])
   if hits:
    self.query("UPDATE directory_automation_messages SET state='held',last_error='An existing ticket with this event key requires reconciliation' WHERE event_key=%s",(m['event_key'],));return
   r=self.zd('GET','users/search.json',params={'query':m['recipient']})
   if not r.ok or r.json().get('next_page'):raise RuntimeError('requester_search_unavailable')
   users=[u for u in r.json()['users'] if (u.get('email') or '').lower()==m['recipient']]
   if len(users)>1 or any(u.get('suspended') or not u.get('active',True) for u in users):raise RuntimeError('requester_requires_review')
   ticket={'external_id':m['event_key'],'subject':m['subject'],'comment':{'body':'Vicrez Installer Assistant (automated): verified inquiry follow-up; prepare one customer message after this private tracking record. Staff owner: '+self.cfg['owner_name']+'. Record the outcome before adding installer_quote_review_complete and solving.','public':False},
    'brand_id':self.cfg['brand_id'],'group_id':self.cfg['group_id'],'assignee_id':self.cfg['owner_zendesk_id'],
    # Existing Zendesk webhook excludes ai-agent, preventing two automated writers.
    'recipient':'b2bsupport@vicrezcom.zendesk.com',
    'tags':['installer_agent_v1','ai-agent','installer_quote_inquiry']+['installer_inquiry_'+str(x) for x in m['record_ids']], 'priority':'normal','status':'open'}
   if users:ticket['requester_id']=users[0]['id']
   else:
    u=self.zd('POST','users.json',json={'user':{'name':'Installer inquiry customer','email':m['recipient'],'role':'end-user','verified':False,'skip_verify_email':True}})
    if u.status_code!=201:raise RuntimeError('requester_creation_unconfirmed')
    ticket['requester_id']=u.json()['user']['id']
   method='POST';path='tickets.json'
  else:
   if self.ticket_human_reply(tid):
    self.query("UPDATE directory_automation_messages SET state='cancelled',last_error='Support ticket has human activity or changed ownership' WHERE event_key=%s",(m['event_key'],));return
   r=self.zd('GET','tickets/'+str(tid)+'.json')
   if not r.ok:raise RuntimeError('ticket_check_unavailable')
   t=r.json()['ticket']
   if 'installer_quote_inquiry' not in t.get('tags',[]) or t.get('recipient')!='b2bsupport@vicrezcom.zendesk.com':
    self.query("UPDATE directory_automation_messages SET state='held',last_error='Existing support conversation requires quote routing safeguards' WHERE event_key=%s",(m['event_key'],));return
   if t.get('email_cc_ids') or t.get('collaborator_ids') or t.get('follower_ids'):raise RuntimeError('ticket_additional_recipients')
   u=self.zd('GET','users/'+str(t['requester_id'])+'.json')
   if not u.ok or u.json()['user']['email'].lower()!=m['recipient']:raise RuntimeError('ticket_recipient_changed')
   ticket={'comment':{'body':m['body'],'public':True},'safe_update':True,'updated_stamp':t['updated_at']}
   method='PUT';path='tickets/'+str(tid)+'.json'
  self.query("UPDATE directory_automation_messages SET state='sending',attempted_at=NOW() WHERE event_key=%s AND state='pending'",(m['event_key'],))
  r=self.zd(method,path,json={'ticket':ticket})
  if r.status_code not in [200,201]:raise RuntimeError('ticket_send_unconfirmed')
  data=r.json();t=data['ticket'];events=data.get('audit',{}).get('events',[])
  if method=='POST':
   # Persist the ticket identity before attempting a public comment. A crash is
   # reconciled as uncertain by dispatch(), never retried as another ticket.
   self.query("UPDATE directory_automation_messages SET ticket_id=%s WHERE event_key=%s",(t['id'],m['event_key']))
   if any(e.get('type') in ('Notification','NotificationWithCcs','WebhookEvent') for e in events):raise RuntimeError('private_ticket_external_effect')
   fresh=self.zd('GET','tickets/'+str(t['id'])+'.json')
   if not fresh.ok:raise RuntimeError('private_ticket_check_unavailable')
   t=fresh.json()['ticket']
   if t.get('email_cc_ids') or t.get('collaborator_ids') or t.get('follower_ids') or t['requester_id']!=ticket['requester_id'] or t['assignee_id']!=self.cfg['owner_zendesk_id']:raise RuntimeError('private_ticket_changed')
   r=self.zd('PUT','tickets/'+str(t['id'])+'.json',json={'ticket':{'comment':{'body':m['body'],'public':True},'safe_update':True,'updated_stamp':t['updated_at']}})
   if not r.ok:raise RuntimeError('ticket_send_unconfirmed')
   data=r.json();t=data['ticket'];events=data.get('audit',{}).get('events',[])
  notices=[e for e in events if e.get('type')=='Notification']
  clean=bool(len(notices)==1 and notices[0].get('recipients')==[t['requester_id']] and not t.get('email_cc_ids') and not t.get('collaborator_ids') and not t.get('follower_ids') and not any(e.get('type')=='WebhookEvent' for e in events) and t.get('assignee_id')==self.cfg['owner_zendesk_id'])
  state='sent' if clean else 'uncertain'
  with self.db:
   with self.db.cursor(cursor_factory=RealDictCursor) as q:
    q.execute('UPDATE directory_automation_messages SET state=%s,ticket_id=%s,sent_at=CASE WHEN %s THEN NOW() ELSE NULL END,last_error=%s WHERE event_key=%s',(state,t['id'],clean,'' if clean else 'Ticket created; requester notification needs reconciliation',m['event_key']))
    for sid in m['record_ids']:
     q.execute('UPDATE directory_automation_cases SET zendesk_ticket_id=%s,updated_at=NOW() WHERE task_key=%s',(t['id'],'inquiry:'+str(sid)))
     q.execute("INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data) VALUES('inquiry',%s,%s,%s,%s,%s)",(str(sid),ACTOR,'customer_followup_'+state,'Support ticket '+str(t['id'])+' assigned to '+self.cfg['owner_name']+'. '+('Requester email notification created; delivery is not proven.' if clean else 'Notification needs reconciliation; no automatic resend.'),Json({'ticket_id':t['id'],'event_key':m['event_key'],'notification_confirmed':clean})))
     if clean:q.execute("UPDATE directory_inquiry_followup SET state=CASE WHEN state='new' THEN 'contacted' ELSE state END,updated_at=NOW() WHERE submission_id=%s AND actor=%s AND state NOT IN ('booked','declined')",(sid,ACTOR))
  atomic(ROOT/'state'/('ticket-'+str(t['id'])+'-'+hashlib.sha256(m['event_key'].encode()).hexdigest()[:10]+'.json'),data)
  self.report['messages'].append({'event':m['event_key'],'ticket_id':t['id'],'state':state})
 def health(self):
  if not self.live:return
  stuck=self.query("SELECT count(*) n FROM directory_automation_messages WHERE state IN ('uncertain','held')")[0]['n']
  ok=not self.report['errors'] and not stuck
  details={'applications_reviewed':len(self.report['applications']),'inquiry_groups_reviewed':len(self.report['inquiries']),'messages_sent':len([m for m in self.report['messages'] if m['state']=='sent']),'held_messages':stuck,'errors':len(self.report['errors']),'policy':POLICY}
  self.query("INSERT INTO directory_operation_runs(name,ok,details) VALUES('installer-agent',%s,%s) ON CONFLICT(name) DO UPDATE SET checked_at=NOW(),ok=EXCLUDED.ok,details=EXCLUDED.details",(ok,Json(details)))
  if not ok:
   day=now().date().isoformat();self.query("INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome,public_message) VALUES(%s,'staff',%s,%s,%s,'staff_alert',%s) ON CONFLICT(event_key) DO NOTHING",('installer-agent:'+day,day,self.cfg['owner_email'],'AGENT-'+day,'The installer agent needs attention. Review the installer operations page and VPS agent report. '+json.dumps(details)))
 def verification_health(self):
  if not self.live:return
  details={'applications_reviewed':len(self.report['applications']),'claims_reviewed':len(self.report['claims']),'errors':len(self.report['errors']),'policy':POLICY,'schedule':'Hourly review and delivery handoffs. Daily contact and inquiry checks','business_sources':self.report.get('business_sources',{}),'max_reviews_per_day':self.cfg['max_ai_reviews_per_day'],'application_followup':self.report.get('application_followup',{}),'monitor_checks':len(self.report.get('handoffs',{}))}
  self.query("INSERT INTO directory_operation_runs(name,ok,details) VALUES('installer-verification',%s,%s) ON CONFLICT(name) DO UPDATE SET checked_at=NOW(),ok=EXCLUDED.ok,details=EXCLUDED.details",(not self.report['errors'],Json(details)))
 def run(self,verification_only=False):
  # A PostgreSQL session lock protects against other hosts as well as overlapping timers.
  if not self.query('SELECT pg_try_advisory_lock(19327,1) AS locked')[0]['locked']:return {'skipped':'another_agent_is_running'}
  try:
   if not verification_only:
    try:self.report['contact_health']=contact_health.run(self,atomic,ROOT)
    except Exception as e:
     self.db.rollback();self.report['errors'].append({'check':'contact_health','error':type(e).__name__})
     if self.live:self.query("INSERT INTO directory_operation_runs(name,ok,details) VALUES('contact-health',false,%s) ON CONFLICT(name) DO UPDATE SET checked_at=NOW(),ok=false,details=EXCLUDED.details",(Json({'error':type(e).__name__,'owner':self.cfg['owner_name']}),))
   if self.live:
    try:self.report['support']=resolution.sync(self)
    except Exception as e:
     self.db.rollback();self.report['errors'].append({'check':'installer-support-sync','error':type(e).__name__})
     # Retain the last successful search watermark for the next retry.
     self.query("UPDATE directory_operation_runs SET ok=false WHERE name='installer-support-sync'")
   self.applications();claims.run(self)
   if self.live:
    if self.cfg.get('monitor_handoff_enabled') is True:
     try:self.report['handoffs']=handoff.reconcile(self,allow_reminders='support' in self.report)
     except Exception as e:
      self.db.rollback();self.report['errors'].append({'check':'quote_handoff','error':type(e).__name__})
    if self.cfg.get('business_sources_enabled') is True:
     try:self.report['business_sources']=business_sources.run(self,contacts=not verification_only and 'contact_health' in self.report)
     except Exception as e:
      self.db.rollback();self.report['errors'].append({'check':'business_sources','error':type(e).__name__})
    if 'support' in self.report and cfg_enabled(self.cfg):
     try:self.report['application_followup']=followups.run(self)
     except Exception as e:
      self.db.rollback();self.report['errors'].append({'check':'application_followup','error':type(e).__name__})
    try:self.report['summary']=resolution.summary(self)
    except Exception as e:
     self.db.rollback();self.report['errors'].append({'check':'installer-decisions','error':type(e).__name__})
   self.verification_health()
   if not verification_only:self.inquiries();self.dispatch();self.health()
  finally:self.query('SELECT pg_advisory_unlock(19327,1)')
  self.report['finished_at']=now().isoformat();atomic(ROOT/'state'/(('verification-latest.json' if verification_only else 'latest.json') if self.live else 'dry-run.json'),self.report)
  return self.report

def main():
 p=argparse.ArgumentParser();p.add_argument('--live',action='store_true');p.add_argument('--verification-only',action='store_true');args=p.parse_args()
 cfg=json.loads((ROOT/'config.json').read_text())
 if args.live and cfg.get('enabled') is not True:raise SystemExit('Live actions are disabled in config.json')
 a=Agent(cfg,args.live)
 try:
  result=a.run(args.verification_only);print(json.dumps({k:result.get(k) for k in ['mode','started_at','finished_at','skipped']}|{'applications':len(result.get('applications',[])),'claims':len(result.get('claims',[])),'inquiry_groups':len(result.get('inquiries',[])),'messages':result.get('messages',[]),'errors':result.get('errors',[])}))
  if result.get('errors'):raise SystemExit(1)
 except Exception as e:
  a.db.rollback();a.report['errors'].append({'error':type(e).__name__});a.verification_health()
  if not args.verification_only:a.health()
  atomic(ROOT/'state'/'failed.json',a.report)
  print(json.dumps({'ok':False,'error':type(e).__name__}));raise SystemExit(1)
 finally:a.db.close()
if __name__=='__main__':main()

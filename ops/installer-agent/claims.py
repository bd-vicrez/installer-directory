"""Prepare business-contact proof. This worker cannot grant owner access."""
import hashlib,json,re,uuid
from datetime import datetime,timezone,timedelta
from urllib.parse import unquote
from psycopg2.extras import RealDictCursor,Json
from rules import ACTOR,host,evidence_checks,ai_valid
from evidence import gather

def stamp():return datetime.now(timezone.utc)
def fingerprint(c):
 return hashlib.sha256(json.dumps({'payload':c['payload_hash'],'shop':c['shop_snapshot'],'update':(c.get('details') or {}).get('applicant_update')},sort_keys=True,default=str).encode()).hexdigest()
def research_input(c):
 # Preserve the public evidence link on both paths. Never pass applicant
 # notes or the private mailbox to public research.
 app={**c['shop_snapshot'],'id':'claim-'+c['id'],'email':'','install_capabilities':[],'details':{'applicant_update':{'evidence_url':((c.get('details') or {}).get('applicant_update') or {}).get('evidence_url')}},'consent_at':c['consent_at'],'consent_version':c['consent_version']}
 return app

def contact_basis(c,ev):
 email=c['email'].strip().lower();domain=email.rsplit('@',1)[-1];site=host(c['shop_snapshot'].get('website',''))
 # No guessed contact, arbitrary domain suffix matching, or agency delegation.
 if not re.fullmatch(r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}",email):return None
 if re.search(r'\b(?:former|ex.employee|researcher|security|test|marketer|marketing|agency|seo|third.party)\b',c.get('relationship',''),re.I):return None
 public=set();mailto=set()
 for p in ev.get('pages',[]):
  if host(p['url'])!=site:continue
  public.update(x.lower() for x in re.findall(r"[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}",p['text']))
  mailto.update(unquote(x[7:].split('?')[0]).lower() for x in p.get('links',[]) if x.lower().startswith('mailto:'))
 identified=(ev.get('ai') or {}).get('business_contact_emails',[])
 if isinstance(identified,list) and email in public and email in mailto and email in identified:return 'published_business_email'
 if site and domain==site:return 'business_website_domain'
 return None

def decide(c,ev):
 if c['shop_snapshot']['status']!='active':return {'state':'staff_attention','reason':'listing_unavailable'}
 if c.get('ownership_conflict'):return {'state':'staff_attention','reason':'ownership_conflict'}
 basis=contact_basis(c,ev)
 if not basis:return {'state':'staff_attention','reason':'business_contact_not_corroborated'}
 app={**c['shop_snapshot'],'install_capabilities':[],'consent_at':c['consent_at'],'consent_version':c['consent_version']}
 checks={k:v for k,v in evidence_checks(app,ev).items() if k!='services_on_website'}
 checks['ai_evidence_review']=ai_valid(ev.get('ai'),ev.get('pages',[]),[])
 missing=[k for k,v in checks.items() if not v]
 return {'state':'staff_attention' if missing else 'awaiting_business_confirmation','reason':'business_evidence_incomplete' if missing else basis,'missing':missing,'checks':checks}

SELECT="""SELECT c.*,directory_shop_identity(i) AS shop_snapshot,
 EXISTS(SELECT 1 FROM directory_owner_grants g WHERE g.installer_id=c.installer_id AND (NOT g.active OR lower(g.email)<>lower(c.email)))
 OR EXISTS(SELECT 1 FROM directory_claims other WHERE other.installer_id=c.installer_id AND other.id<>c.id
   AND other.status IN ('pending','needs_information','verified') AND lower(other.email)<>lower(c.email)) AS ownership_conflict
 FROM directory_claims c JOIN installers i ON i.id=c.installer_id"""

# The owner portal also uses directory_claims for edits awaiting publication.
# Exclude either owner marker before research and recheck under the row lock
# in both success and retry paths, even if ownership changed during research.
PROOF_CANDIDATE="c.owner_grant_id IS NULL AND c.consent_version <> 'owner-profile-v1'"
LOCK_CLAIM=SELECT+' WHERE c.id=%s AND '+PROOF_CANDIDATE+' FOR UPDATE OF c,i'

def commit(agent,c,ev,d):
 key='claim:'+c['id'];fp=fingerprint(c)
 with agent.db:
  with agent.db.cursor(cursor_factory=RealDictCursor) as q:
   q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',(key,))
   q.execute(LOCK_CLAIM,(c['id'],));fresh=q.fetchone()
   q.execute('SELECT * FROM directory_action_assignments WHERE task_key=%s FOR UPDATE',(key,));assignment=q.fetchone()
   q.execute('SELECT * FROM directory_automation_cases WHERE task_key=%s FOR UPDATE',(key,));case=q.fetchone()
   if not fresh or fresh['status'] not in ('pending','needs_information') or fingerprint(fresh)!=fp or (fresh['reviewer'] and fresh['reviewer']!=ACTOR) or (assignment and (assignment['actor']!=ACTOR or assignment['assigned_to'])) or (case and case['paused']):return 'changed_or_human_owned'
   if (fresh['email']!=c['email'] or fresh['relationship']!=c['relationship']
       or fresh['consent_at']!=c['consent_at'] or fresh['consent_version']!=c['consent_version']
       or (case and case['owner_name']!=ACTOR)):return 'changed_or_human_owned'
   if fresh['ownership_conflict']:d={'state':'staff_attention','reason':'ownership_conflict'}
   elif d.get('state')=='awaiting_business_confirmation':
    # Do not trust a cached or caller-supplied "ready" flag. Re-evaluate
    # all evidence on the locked record before creating a proof.
    d=decide(fresh,ev)
    if d['state']=='awaiting_business_confirmation':
     q.execute("""SELECT 1 FROM directory_notifications WHERE lower(recipient)=lower(%s)
       AND state IN ('held','not_delivered','uncertain','failed') LIMIT 1""",(fresh['email'],))
     if q.fetchone():d={'state':'staff_attention','reason':'delivery_hold'}
   # Existing proof is never silently resent. Expiry and changed inputs need staff review.
   q.execute('SELECT id,expires_at,consumed_at,cancelled_at,created_at FROM directory_claim_verifications WHERE claim_id=%s ORDER BY created_at DESC,id DESC LIMIT 1',(c['id'],));prior=q.fetchone()
   recovery=None
   if case and case['state']=='recovery_requested':
    q.execute('SELECT created_at FROM directory_claim_recovery_requests WHERE claim_id=%s ORDER BY created_at DESC LIMIT 1',(c['id'],));recovery=q.fetchone()
   recovering=bool(recovery and prior and recovery['created_at']>=prior['created_at'] and prior['cancelled_at'] and not prior['consumed_at'])
   if prior and not recovering:
    if case and case['state']=='awaiting_business_confirmation' and prior['expires_at']>stamp() and fingerprint(fresh)==case['fingerprint']:return 'awaiting_existing_proof'
    d={'state':'staff_attention','reason':'proof_expired_or_request_changed'}
   if d['state']=='awaiting_business_confirmation':
    q.execute("SELECT 1 FROM directory_claim_verifications v JOIN directory_claims other ON other.id=v.claim_id WHERE other.installer_id=%s AND v.created_at>NOW()-INTERVAL '7 days' AND (v.claim_id<>%s OR NOT %s)",(c['installer_id'],c['id'],recovering))
    if q.fetchone():d={'state':'staff_attention','reason':'recent_verification_request'}
   if d['state']=='awaiting_business_confirmation':
    vid=str(uuid.uuid4());due=stamp()+timedelta(hours=48)
    q.execute('INSERT INTO directory_claim_verifications(id,claim_id,recipient,claim_payload_hash,shop_snapshot,evidence,expires_at) VALUES(%s,%s,%s,%s,%s,%s,%s)',(vid,c['id'],c['email'].lower(),c['payload_hash'],Json(c['shop_snapshot']),Json({'decision':d,'research':ev}),due))
    q.execute("INSERT INTO directory_notifications(event_key,kind,record_id,recipient,reference,outcome,public_message) VALUES(%s,'claim',%s,%s,%s,'ownership_verification',%s) ON CONFLICT(event_key) DO NOTHING",('claim-proof:'+vid,vid,c['email'].lower(),'CLM-'+c['id'][:8].upper(),'Shop: '+c['shop_snapshot']['business_name']))
    message='We corroborated your business contact. Open the private verification email and confirm your authority within 48 hours. Owner access is not granted until you complete that step.'
    step='Await one-time business email confirmation. Access is pending. Check outstanding listing corrections separately.'
   else:
    due=stamp()+timedelta(days=7)
    message='We could not independently verify your authority to manage this listing. Reply with your claim reference to b2bsupport@vicrezcom.zendesk.com so we can verify through an established business contact. Owner access is pending. Public listing corrections are handled separately.'
    step='Staff verification required: '+d['reason']+'. Do not grant access based on public identity alone.'
    q.execute('UPDATE directory_claim_verifications SET cancelled_at=NOW() WHERE claim_id=%s AND consumed_at IS NULL AND cancelled_at IS NULL',(c['id'],))
   note=('Automated ownership review: '+d['reason']+'. Missing: '+', '.join(d.get('missing',[])))[:1500]
   changed=fresh['status']!='needs_information' or fresh['public_message']!=message
   q.execute("UPDATE directory_claims SET status='needs_information',reviewer=%s,review_note=%s,public_message=%s,reviewed_at=CASE WHEN %s THEN NOW() ELSE reviewed_at END WHERE id=%s",(ACTOR,note,message,changed,c['id']))
   if changed and d['state']=='staff_attention':
    q.execute("""UPDATE directory_notifications n SET state='held',last_error='Existing delivery hold. Confirm the business contact before further email.',updated_at=NOW()
     WHERE n.event_key='claim:'||%s||':review:'||(SELECT reviewed_at::text FROM directory_claims WHERE id=%s) AND n.state='pending'
     AND EXISTS (SELECT 1 FROM directory_notifications p WHERE lower(p.recipient)=lower(n.recipient)
      AND p.id<>n.id AND p.state IN ('held','not_delivered','uncertain','failed'))""",(c['id'],c['id']))
   if d['state']=='awaiting_business_confirmation' and changed:
    # The proof email contains this same update. Keep the trigger's audit row,
    # but do not send a redundant second email for the same review transaction.
    q.execute("UPDATE directory_notifications SET state='expired',last_error='Review update included in ownership verification email',updated_at=NOW() WHERE event_key='claim:'||%s||':review:'||(SELECT reviewed_at::text FROM directory_claims WHERE id=%s) AND state='pending'",(c['id'],c['id']))
   agent.save_case(q,'claim',c['id'],d['state'],step,due,fp,{'decision':d,'research':ev},paused=d['state']=='staff_attention')
   agent.assign(q,'claim',c['id'],step,due)
   q.execute("INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data) VALUES('claim',%s,%s,'automated_verification_review',%s,%s)",(c['id'],ACTOR,note,Json(d)))
   return d['state']

# A recent agent-owned hold gets one scheduled public check. An audited
# correction after its latest review can bring that check forward or refresh
# stale evidence. Ticket links also update a.updated_at, so use the review
# history, not the case edit time. Never issue a proof or release a hold.
RECHECK=SELECT+""" JOIN directory_automation_cases a ON a.task_key='claim:'||c.id
 JOIN directory_action_assignments x ON x.task_key=a.task_key
 CROSS JOIN LATERAL (
   SELECT max(h.created_at) AS corrected_at FROM directory_review_audit h
   WHERE h.record_id=i.id AND h.created_at<=NOW()
    AND ((h.kind='installer' AND h.action IN ('listing_corrected','address-correction','phone-correction'))
      OR (h.kind='listing-correction' AND h.action='approved'))
    AND h.created_at>GREATEST(c.submitted_at,c.reviewed_at,
      (SELECT max(r.created_at) FROM directory_review_audit r WHERE r.kind='claim'
       AND r.record_id=c.id AND r.action IN ('automated_verification_review','held_evidence_recheck')))
 ) fix
 WHERE c.status='needs_information' AND c.consent_version='listing-claim-v1'
 AND c.consent_at IS NOT NULL AND c.owner_grant_id IS NULL AND c.submitted_at>NOW()-INTERVAL '30 days'
 AND lower(trim(c.relationship)) IN ('owner','shop owner','business owner','manager','general manager','co-owner','co owner','owner/operator')
 AND c.reviewer=%s AND a.owner_name=%s AND x.actor=%s AND x.assigned_to IS NULL
 AND a.paused AND a.state='staff_attention' AND x.workflow IN ('open','waiting')
 AND (fix.corrected_at IS NOT NULL OR (a.next_check_at<=NOW() AND NOT (a.evidence ? 'automatic_recheck')))
 AND a.evidence->'decision'->>'reason' IN ('business_evidence_incomplete','business_contact_not_corroborated')
 AND NOT (a.evidence ? 'callback_requested')
 AND i.status='active' AND trim(i.website)<>'' AND trim(i.phone)<>'' AND trim(i.street_address)<>''
 AND trim(i.city)<>'' AND trim(i.state)<>'' AND trim(i.zip_code)<>''
 AND NOT EXISTS(SELECT 1 FROM directory_claim_verifications p WHERE p.claim_id=c.id)
 AND NOT EXISTS(SELECT 1 FROM directory_owner_grants g WHERE g.installer_id=c.installer_id)
 AND NOT EXISTS(SELECT 1 FROM directory_claims o WHERE o.installer_id=c.installer_id AND o.id<>c.id AND o.status IN ('pending','needs_information','verified'))"""
RECHECK_BUDGET=""" AND NOT EXISTS(SELECT 1 FROM directory_automation_attempts t WHERE t.application_id=a.task_key AND t.created_at>NOW()-INTERVAL '12 hours'
   AND (fix.corrected_at IS NULL OR t.created_at>=fix.corrected_at))
 AND (SELECT count(*) FROM directory_automation_attempts t WHERE t.application_id=a.task_key AND t.created_at>=COALESCE(fix.corrected_at,a.next_check_at))<2"""
def recheck_holds(agent,remaining):
 if remaining<=0:return
 params=(ACTOR,ACTOR,ACTOR)
 for c in agent.query(RECHECK+RECHECK_BUDGET+" ORDER BY fix.corrected_at NULLS LAST,a.next_check_at LIMIT %s",params+(min(2,remaining),)):
  key='claim:'+c['id']
  if agent.live:agent.query('INSERT INTO directory_automation_attempts(application_id) VALUES(%s)',(key,))
  try:
   ev=gather(research_input(c),agent.cfg)
   decision=decide(c,ev)
  except Exception as e:
   agent.report['errors'].append({'claim':'CLM-'+c['id'][:8].upper(),'error':type(e).__name__})
   continue
  ready=decision['state']=='awaiting_business_confirmation'
  step=('Business evidence now matches. Ask the claimant to request fresh verification through their private status link.' if ready else
        'Contact the shop independently using its published business contact. Ask for evidence of the claimant’s authority.' if decision['reason']=='business_contact_not_corroborated' else
        'Check missing business evidence: '+', '.join(decision.get('missing',[])).replace('_',' ')+'.')+' Access remains on hold.'
  if agent.live:
   with agent.db:
    with agent.db.cursor(cursor_factory=RealDictCursor) as q:
     q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',(key,))
     q.execute(RECHECK+' AND c.id=%s FOR UPDATE OF c,i,a,x',params+(c['id'],));fresh=q.fetchone()
     if not fresh or fresh['ownership_conflict'] or fingerprint(fresh)!=fingerprint(c) or fresh['email']!=c['email'] or fresh['relationship']!=c['relationship'] or fresh['consent_at']!=c['consent_at']:continue
     summary={'checked_at':stamp().isoformat(),'reason':decision['reason'],'missing':decision.get('missing',[]),'matches':ready}
     q.execute("UPDATE directory_automation_cases SET evidence=evidence||%s,next_step=%s,updated_at=NOW() WHERE task_key=%s",(Json({'automatic_recheck':summary}),step,key))
     q.execute("INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data) VALUES('claim',%s,%s,'held_evidence_recheck',%s,%s)",(c['id'],ACTOR,step,Json(summary)))
  agent.report['claims'].append({'reference':'CLM-'+c['id'][:8].upper(),'business':c['shop_snapshot']['business_name'],'decision':decision,'result':'evidence_only_hold'})

def run(agent):
 rows=agent.query(SELECT+f""" LEFT JOIN directory_automation_cases a ON a.task_key='claim:'||c.id
  LEFT JOIN directory_action_assignments x ON x.task_key='claim:'||c.id
  WHERE {PROOF_CANDIDATE} AND c.status IN ('pending','needs_information') AND (c.reviewer='' OR c.reviewer=%s)
   AND (x.actor IS NULL OR x.actor=%s) AND x.assigned_to IS NULL AND NOT COALESCE(a.paused,false)
  ORDER BY (a.task_key IS NULL) DESC,(a.state='recovery_requested') DESC,a.updated_at NULLS FIRST,c.submitted_at LIMIT 500""",(ACTOR,ACTOR))
 used=agent.query("SELECT count(*) n FROM directory_automation_attempts WHERE created_at>=date_trunc('day',NOW())")[0]['n'];attempted=0
 for c in rows:
  prior=agent.case('claim:'+c['id']);fp=fingerprint(c)
  if prior and prior['fingerprint']==fp and prior['next_check_at']>stamp():continue
  if attempted>=max(1,agent.cfg['max_applications_per_run']//2) or used>=agent.cfg['max_ai_reviews_per_day']:break
  used+=1;attempted+=1
  if agent.live:agent.query('INSERT INTO directory_automation_attempts(application_id) VALUES(%s)',('claim:'+c['id'],))
  try:
   app=research_input(c)
   # Conflicts, missing sites and explicitly external/test relationships never need model calls.
   ev={'pages':[]} if c['ownership_conflict'] or (prior and prior['state']=='awaiting_business_confirmation') or not all(app.get(k) for k in ('website','phone','street_address','city','state','zip_code')) or re.search(r'\b(?:former|researcher|test|marketing|marketer|agency)\b',c['relationship'],re.I) else gather(app,agent.cfg)
   d=decide(c,ev);result=commit(agent,c,ev,d) if agent.live else d['state']
   agent.report['claims'].append({'reference':'CLM-'+c['id'][:8].upper(),'business':c['shop_snapshot']['business_name'],'decision':d,'result':result})
  except Exception as e:
   agent.db.rollback();agent.report['errors'].append({'claim':'CLM-'+c['id'][:8].upper(),'error':type(e).__name__})
   # Reserve the failed attempt and put it behind older work; no applicant message
   # is sent when a research provider failed. Recheck human ownership under lock.
   if agent.live:
    with agent.db:
     with agent.db.cursor(cursor_factory=RealDictCursor) as q:
      key='claim:'+c['id'];q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',(key,))
      q.execute(LOCK_CLAIM,(c['id'],));fresh=q.fetchone()
      q.execute('SELECT actor,assigned_to FROM directory_action_assignments WHERE task_key=%s',(key,));assignment=q.fetchone()
      q.execute('SELECT paused,state FROM directory_automation_cases WHERE task_key=%s FOR UPDATE',(key,));case=q.fetchone()
      if fresh and fresh['status'] in ('pending','needs_information') and fingerprint(fresh)==fp and (not fresh['reviewer'] or fresh['reviewer']==ACTOR) and (not assignment or (assignment['actor']==ACTOR and not assignment['assigned_to'])) and (not case or not case['paused']):
       agent.save_case(q,'claim',c['id'],'recovery_requested' if case and case['state']=='recovery_requested' else 'retry','Evidence source unavailable; retry after one hour. No owner access granted.',stamp()+timedelta(hours=1),fp,{'error':type(e).__name__})
 # Keep a fifth of the shared daily allowance for fresh work instead of background rechecks.
 reserve=agent.cfg['max_ai_reviews_per_day']//5
 recheck_holds(agent,min(agent.cfg['max_ai_reviews_per_day']-used-reserve,max(1,agent.cfg['max_applications_per_run']//2)-attempted))

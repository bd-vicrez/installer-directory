"""Read-only public checks. These records cannot enable a route or grant ownership."""
from datetime import datetime, timezone, timedelta
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import unquote
import re
from psycopg2.extras import Json, RealDictCursor
from rules import phone, host, address_on_page, collect_pages, utc, ACTOR
from map_recovery import places, match
import contact_health

CONTACTS="""SELECT i.id,i.business_name,i.slug,i.phone,i.website,i.street_address,i.city,i.state,i.zip_code,i.google_place_id,
 directory_shop_identity(i) snapshot,i.routing_email, entry->>'state' health, entry->>'reason' cause
 FROM directory_operation_runs o CROSS JOIN LATERAL jsonb_array_elements(o.details->'issues') entry
 JOIN installers i ON i.id=entry->>'installer_id'
 WHERE o.name='contact-health' AND entry->>'paused_by_checker'='true' AND i.status='active'
 AND NOT i.quote_routing_enabled AND NOT i.owner_inquiry_paused"""
CLAIMS="""SELECT c.id claim_id,i.id,i.business_name,i.phone,i.website,i.street_address,i.city,i.state,i.zip_code,i.google_place_id,
 directory_shop_identity(i) snapshot,c.payload_hash,c.email,c.relationship,c.details->'applicant_update' applicant_update,
 (COALESCE(a.due_at,z.next_check_at,c.submitted_at+interval '48 hours')<=now()) overdue,
 (SELECT r.after_data FROM directory_review_audit r WHERE r.kind='claim' AND r.record_id=c.id AND r.action='business_sources'
 ORDER BY r.created_at DESC,r.id DESC LIMIT 1) prior
 FROM directory_claims c JOIN installers i ON i.id=c.installer_id
 JOIN directory_automation_cases z ON z.task_key='claim:'||c.id
 LEFT JOIN directory_action_assignments a ON a.task_key=z.task_key
 WHERE c.owner_grant_id IS NULL AND c.consent_version<>'owner-profile-v1' AND c.status IN ('pending','needs_information')
 AND i.status='active' AND z.paused AND z.state='staff_attention'"""
def public_numbers(page):
    return {phone(m[0]) for m in re.finditer(r'(?<!\d)(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}(?!\d)',page['text'])}

def mailbox(pages,site):
    found=set()
    for p in pages:
        if host(p['url'])!=site:continue
        displayed={v.lower() for v in re.findall(r'[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}',p['text'])}
        linked={unquote(x[7:].split('?')[0]).lower() for x in p['links'] if x.lower().startswith('mailto:')}
        for email in displayed|linked:
            if not re.fullmatch(r'[a-z0-9][a-z0-9.+_-]{0,63}@[a-z0-9.-]+',email):continue
            domain=contact_health.email_domain(email)
            if not domain or (domain!=site and not (email in displayed & linked and domain in {'gmail.com','outlook.com','yahoo.com','hotmail.com'})):continue
            if re.search('^(info@example|example|youremail|yourname|sample|test@|privacy|abuse|noreply|no-reply|webmaster|careers|legal|unsubscribe|marketing)',email):continue
            found.add(email)
    return next(iter(found)) if len(found)==1 else None

def evaluate(i,results,pages):
    p=match(i,results)
    number=phone(i['phone']);site=host(i['website'])
    same=bool(site and p and site==host(p.get('websiteUri','')))
    same_number=bool(number and p and number==phone(p.get('nationalPhoneNumber')))
    own=[page for page in pages if site and host(page['url'])==site]
    on_site=next((page for page in own if number and number in public_numbers(page)),None)
    street=any(address_on_page(i,page['text'],official=True) for page in own)
    ready=bool(on_site and same_number and same)
    evidence=dict(checked_at=datetime.now(timezone.utc).isoformat(),place_match=bool(p),
        place_id=p['id'] if p else None,site_match=same,directory_phone=same_number,website_phone=bool(on_site),
        website_address=street,site=site,source_hash=on_site['sha256'] if on_site else None,
        path=on_site['url'].split('?')[0].split('#')[0][:400] if on_site else None,
        phone=number if ready else None,ready=ready)
    if not i.get('claim_id') and ready:
        evidence['candidate']=mailbox(own,site)
    return evidence

def research(i,key):
    errors=[]
    try:
        # Only public listing data, never an applicant-supplied destination.
        row=i.copy()
        if not row.get('street_address'):row['street_address']=''
        results=places(row,key)
    except Exception:
        results=[];errors.append('directory_unavailable')
    try:pages=collect_pages(i['website'])
    except Exception:
        pages=[];errors.append('website_unavailable')
    return dict(evaluate(i,results,pages),errors=errors)

def binding(i):
    v={k:i.get(k) for k in ('snapshot','google_place_id')}
    if i.get('claim_id'):
        v.update({k:i.get(k) for k in ('payload_hash','email','relationship','applicant_update')})
    else:v['recipient_hash']=contact_health.recipient_key(i['routing_email'])
    return v

def current(i,old):
    if not old or old.get('binding')!=binding(i):return False
    age=datetime.now(timezone.utc)-utc(old['checked_at'])
    return timedelta(0)<=age<timedelta(days=1 if old.get('errors') else 6)

def gather(agent,contacts=True,limit=10):
    shops=agent.query(CONTACTS) if contacts else []
    claims=agent.query(CLAIMS+' ORDER BY overdue DESC,c.id')
    if contacts:
        prior=agent.query("SELECT details FROM directory_operation_runs WHERE name='installer-contact-recovery'")
        by_id={r['id']:r for r in prior[0]['details']['shops']} if prior else {}
        for i in shops:i['prior']=by_id.get(i['id'])
    todo=[]
    for i in claims+shops:
        if current(i,i.get('prior')):i['proof']=i['prior']
        else:todo.append(i)
    todo.sort(key=lambda x:(bool(x.get('prior')),x.get('prior',{}).get('checked_at','') if x.get('prior') else ''))
    with ThreadPoolExecutor(max_workers=4) as pool:
        for i,ev in zip(todo[:limit],pool.map(lambda x:research(x,agent.cfg['google_key']),todo[:limit])):
            i['proof']=dict(ev,binding=binding(i))
    return shops,claims

def check_candidates(agent,shops):
    checks=[dict(id=i['id'],business_name=i['business_name'],routing_email=i['proof']['candidate'],quote_routing_enabled=False)
        for i in shops if i.get('proof',{}).get('candidate')]
    report=contact_health.inspect(checks,agent.cfg.get('contact_health_sendgrid_key')) if checks else {'results':[]}
    for result in report['results']:
        i=next(x for x in shops if x['id']==result['installer_id'])
        ev=i['proof']
        held=agent.query("""SELECT 1 FROM directory_notifications WHERE lower(recipient)=lower(%s)
            AND state IN ('failed','uncertain','not_delivered','held') LIMIT 1""",(ev['candidate'],))
        ev['mail_check']='delivery_hold' if held else result['state']
        ev['mail_reason']=result['reason']
    return report.get('provider_errors',[])

def save_claim(agent,i):
    proof=i.get('proof')
    if not proof:return 'pending'
    with agent.db:
        with agent.db.cursor(cursor_factory=RealDictCursor) as q:
            q.execute('SELECT pg_advisory_xact_lock(19313,hashtext(%s))',('claim:'+i['claim_id'],))
            q.execute(CLAIMS+' AND c.id=%s FOR UPDATE OF c,i,z',(i['claim_id'],))
            fresh=q.fetchone()
            if not fresh or not current(fresh,proof) or fresh['prior']!=i['prior']:return 'changed'
            # Do not take a case away from its human reviewer. Record evidence
            # and a single escalation per overdue period in the existing history.
            if proof!=fresh['prior']:
                note='Independent public checks. '+('; '.join(k.replace('_',' ')+(' matched' if proof[k] else ' unconfirmed')
                    for k in ('place_match','site_match','directory_phone','website_phone','website_address')))
                note+='. '+('Staff callback required.' if proof['ready'] else 'No verified callback number. Confirm authority separately.')
                q.execute("""INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data)
                    VALUES('claim',%s,%s,'business_sources',%s,%s)""",(i['claim_id'],ACTOR,note,Json(proof)))
            if fresh['overdue']:
                q.execute("""INSERT INTO directory_review_audit(kind,record_id,actor,action,note,after_data)
                  SELECT 'claim',%s,%s,'callback_escalated',%s,%s WHERE NOT EXISTS
                  (SELECT 1 FROM directory_review_audit r WHERE kind='claim' AND record_id=%s
                   AND action='callback_escalated' AND created_at>now()-interval '7 days')""",
                  (i['claim_id'],ACTOR,'Overdue. Escalated to '+agent.cfg['owner_name']+' for independent review. Access remains on hold.',
                   Json({'ready':proof['ready']}),i['claim_id']))
            return 'escalated' if fresh['overdue'] else 'reviewed'

def publish(agent,shops,claims,contacts=True,failures=None):
    result={'claims':len(claims),'overdue':0,'callback_ready':0,'pending':0,'shops':len(shops)}
    for i in claims:
        state=save_claim(agent,i)
        if state=='escalated':result['overdue']+=1
        if state in ('changed','pending'):result['pending']+=1
        elif i['proof']['ready']:result['callback_ready']+=1
    if contacts:
        records=[]
        for i in shops:
            proof=i.get('proof',{})
            records.append(dict(proof,id=i['id'],slug=i['slug'],health=i['health'],cause=i['cause']))
        agent.query("""INSERT INTO directory_operation_runs(name,ok,details) VALUES('installer-contact-recovery',%s,%s)
            ON CONFLICT(name) DO UPDATE SET checked_at=NOW(),ok=EXCLUDED.ok,details=EXCLUDED.details""",
            (not failures,Json(dict(shops=records,provider_errors=failures or []))))
    return result

def run(agent,contacts=False):
    if not agent.live:return {}
    shops,claims=gather(agent,contacts,limit=12 if contacts else 4)
    failures=check_candidates(agent,shops) if contacts else []
    return publish(agent,shops,claims,contacts,failures)

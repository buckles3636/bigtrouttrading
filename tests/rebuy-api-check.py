#!/usr/bin/env python3
"""Only the disposable bigtrout-check API/database; never run against production."""
import http.cookiejar,json,subprocess,urllib.request,urllib.error,uuid,time
BASE='http://localhost:18101'
jar=http.cookiejar.CookieJar();opener=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
def call(path,data=None):
    req=urllib.request.Request(BASE+'/api/'+path,data=None if data is None else json.dumps(data).encode(),headers={'Origin':BASE,'Content-Type':'application/json'})
    try:
        with opener.open(req,timeout=20) as r:return r.status,json.load(r)
    except urllib.error.HTTPError as e:return e.code,json.load(e)
def sql(q):
    return subprocess.check_output(['docker','exec','bigtrout-check-db-1','psql','-U','bigtrout','-d','bigtrout','-At','-v','ON_ERROR_STOP=1','-c',q],text=True).strip()
def portfolio():return next(p for p in call('pond')[1]['portfolios'] if p['id']==uid)
for _ in range(30):
    try:
        if call('health')[0]==200:break
    except OSError:time.sleep(.2)
rules=call('rules')[1]
assert call('register',{'name':'Odessa','registrationPassword':'aaaaaa','password':'test-rebuy','confirmPassword':'test-rebuy','acceptedRules':True,'rulesVersion':rules['version'],'confirmedFunding':True})[0]==200
uid=call('pond')[1]['me']['id']
entry={'requestId':str(uuid.uuid4()),'data':{'type':'fee','amount':'85','note':'Disposable rebuy test'}}
assert call('events',entry)[0]==200
p=portfolio();assert (p['cash'],p['capital'],p['profit'],p['rebuyTotal'],p['buyInNumber'])==('100','185','-85','85',2),p
assert call('events',entry)[0]==200
assert sql(f"SELECT count(*) FROM events WHERE user_id='{uid}' AND data->>'type'='rebuy'")=='1'
assert call('events',{'requestId':str(uuid.uuid4()),'data':{'type':'rebuy','amount':'85','note':''}})[0]==400
# Independent worker sees the same ledger and adds only the next required contribution.
sql(f"INSERT INTO events(id,user_id,request_id,data) VALUES(gen_random_uuid(),'{uid}',gen_random_uuid(),'{{\"type\":\"fee\",\"amount\":\"90\",\"note\":\"worker test\"}}')")
compose=['docker','compose','--env-file','/tmp/bigtrout-hardening-test.env','-f','tests/hardening.compose.yaml']
for _ in range(2):subprocess.run([*compose,'run','--rm','worker'],check=True,stdout=subprocess.DEVNULL)
assert sql(f"SELECT count(*) FROM events WHERE user_id='{uid}' AND data->>'type'='rebuy'")=='2'
assert sql(f"SELECT sum((data->>'amount')::numeric) FROM events WHERE user_id='{uid}' AND data->>'type'='rebuy'")=='175'
# Separate fictional account tests backdated repair, graph changes and rerun refusal.
other=str(uuid.uuid4())
sql(f"""INSERT INTO users(id,name,name_key) VALUES('{other}','Marlow','marlow');
INSERT INTO events(id,user_id,request_id,data,published_at) VALUES
(gen_random_uuid(),'{other}',gen_random_uuid(),'{{"type":"initial","amount":"100","note":""}}','2026-10-01'),
(gen_random_uuid(),'{other}',gen_random_uuid(),'{{"type":"fee","amount":"85","note":""}}','2026-10-02'),
(gen_random_uuid(),'{other}',gen_random_uuid(),'{{"type":"fee","amount":"85","note":""}}','2026-10-03');
INSERT INTO snapshots(user_id,at,equity,profit,stale) VALUES('{other}','2026-10-02 00:01Z',15,-85,false),('{other}','2026-10-03 00:01Z',-70,-170,false);""")
cmd=['docker','run','--rm','--network','bigtrout-check_default','-e','DATABASE_URL=postgres://bigtrout:test-database-owner@db:5432/bigtrout','bigtrout-runtime:hardened','node','scripts/backfill-rebuys.ts',other]
plan=json.loads(subprocess.check_output(cmd,text=True));assert plan['total']=='170' and len(plan['plan'])==2
before=sql(f"SELECT md5(string_agg(data::text,'|' ORDER BY id)) FROM events WHERE user_id='{uid}'")
result=json.loads(subprocess.check_output([*cmd,'apply','170','2'],text=True));assert result['cash']=='100' and result['profit']=='-170' and result['buyInNumber']==3
assert sql(f"SELECT string_agg(equity::text||','||profit::text,';' ORDER BY at) FROM snapshots WHERE user_id='{other}' AND at<'2026-10-04'")=='100,-85;100,-170'
assert before==sql(f"SELECT md5(string_agg(data::text,'|' ORDER BY id)) FROM events WHERE user_id='{uid}'")
assert subprocess.run([*cmd,'apply','170','2'],capture_output=True).returncode!=0
print('PASS: API immediate rebuy/retry/manual rejection, restricted worker repeat checks, targeted historical repair/graph/profit, no cross-user changes and duplicate repair refusal.')

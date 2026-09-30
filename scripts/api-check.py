import json,urllib.request,urllib.error,uuid
base='http://localhost:8101'
def call(path,body=None,cookie=None,origin=base):
 headers={'Origin':origin}
 if body is not None: headers['Content-Type']='application/json'
 if cookie: headers['Cookie']=cookie
 req=urllib.request.Request(base+'/api/'+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)
 try:
  with urllib.request.urlopen(req) as r:return r.status,json.load(r),r.headers.get('Set-Cookie','').split(';')[0]
 except urllib.error.HTTPError as e:return e.code,json.load(e),''
rules=call('rules')[1]
from pathlib import Path
secret=dict(x.split('=',1) for x in Path('./.env').read_text().splitlines())['REGISTRATION_PASSWORD']
body={'name':'Odessa','registrationPassword':secret,'password':'UniqueTestingPasswordOnly','confirmPassword':'UniqueTestingPasswordOnly','acceptedRules':True,'rulesVersion':rules['version'],'confirmedFunding':True}
assert call('pond')[0]==401
assert call('register',{**body,'acceptedRules':False})[0]==400
assert call('register',{**body,'rulesVersion':'old'})[0]==400
assert call('register',{**body,'name':'Admin'})[0]==400
assert call('register',body,origin='https://evil.invalid')[0]==403
status,result,cookie=call('register',body);assert status==200,(status,result)
assert call('register',{**body,'name':'ODESSA'})[0]==409
assert call('login',{'name':'Odessa','password':secret})[0]==401
assert call('login',{'name':'odessa','password':body['password']})[0]==200
pond=call('pond',cookie=cookie)[1];assert len(pond['portfolios'])==1;assert pond['portfolios'][0]['equity']=='100';assert len(pond['portfolios'][0]['history'])>=1
assert call('marks',{'instrumentId':'A','price':'1','asOf':'2026-09-29T00:00:00Z','evidence':'test evidence only'},cookie)[0]==403
entry={'requestId':str(uuid.uuid4()),'data':{'type':'fee','amount':'1','note':'API verification'}}
assert call('events',entry,cookie)[0]==200
assert call('events',entry,cookie)[0]==200
assert call('events',{**entry,'data':{**entry['data'],'amount':'2'}},cookie)[0]==409
assert call('pond',cookie=cookie)[1]['portfolios'][0]['equity']=='99'
assert call('logout',{},cookie)[0]==200
assert call('pond',cookie=cookie)[0]==401
print('API checks passed: rules gate, unique names, personal login, CSRF, permissions, graph creation, idempotency, logout')

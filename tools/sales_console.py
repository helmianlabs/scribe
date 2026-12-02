"""DairyForge Sales Console — Python 3.11+, standard library only.
Run: FIRECRAWL_API_KEY=... python sales_console.py
Open http://127.0.0.1:8765 . Keep localhost only; never expose publicly.
"""
import csv, io, json, os, sqlite3, urllib.request, urllib.parse
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from html import escape
from datetime import datetime, timezone

DB=os.environ.get("SALES_DB","sales_console.sqlite3")
KEY=os.environ.get("FIRECRAWL_API_KEY","")
PORT=int(os.environ.get("SALES_PORT","8765"))
def conn():
 c=sqlite3.connect(DB);c.row_factory=sqlite3.Row
 c.execute("""CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY,company TEXT NOT NULL,sector TEXT DEFAULT 'First Use',contact TEXT DEFAULT '',title TEXT DEFAULT '',phone TEXT DEFAULT '',email TEXT DEFAULT '',website TEXT DEFAULT '',source TEXT DEFAULT '',status TEXT DEFAULT 'Research',notes TEXT DEFAULT '',updated TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(company,sector))""")
 c.commit();return c
def rows():
 with conn() as c:return [dict(x) for x in c.execute("SELECT * FROM leads ORDER BY CASE status WHEN 'Pilot' THEN 0 WHEN 'Demo' THEN 1 WHEN 'Contacted' THEN 2 ELSE 3 END,company")]
def upsert(d):
 company=str(d.get("company","")).strip()
 if not company:raise ValueError("Company required")
 sector=str(d.get("sector","First Use"))[:60]
 fields=['contact','title','phone','email','website','source','status','notes']
 vals=[str(d.get(k,""))[:4000] for k in fields]
 with conn() as c:
  c.execute("INSERT INTO leads(company,sector,"+",".join(fields)+") VALUES("+",".join("?" for _ in range(2+len(fields)))+") ON CONFLICT(company,sector) DO UPDATE SET "+",".join(k+"=CASE WHEN excluded."+k+" != '' THEN excluded."+k+" ELSE leads."+k+" END" for k in fields)+",updated=CURRENT_TIMESTAMP",[company,sector]+vals)
  c.commit()
def research(url):
 p=urllib.parse.urlparse(url)
 if p.scheme not in ('https',) or not p.hostname or p.username or p.password:raise ValueError("Public HTTPS URL required")
 import ipaddress,socket
 host=p.hostname.lower()
 if host in ('localhost',) or host.endswith(('.local','.internal')):raise ValueError("Local host blocked")
 for info in socket.getaddrinfo(host,443,type=socket.SOCK_STREAM):
  if not ipaddress.ip_address(info[4][0]).is_global:raise ValueError("Private address blocked")
 if not KEY:raise ValueError("Set FIRECRAWL_API_KEY on the server")
 data=json.dumps({"url":url,"formats":["markdown"],"onlyMainContent":True}).encode()
 req=urllib.request.Request("https://api.firecrawl.dev/v2/scrape",data,{"Authorization":"Bearer "+KEY,"Content-Type":"application/json"},method="POST")
 with urllib.request.urlopen(req,timeout=25) as r:out=json.load(r)
 body=out.get("data",{})
 return {"url":url,"title":body.get("metadata",{}).get("title",""),"markdown":str(body.get("markdown",""))[:18000]}
HTML=r'''<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DairyForge Sales Console</title><style>body{font:15px system-ui;background:#0d1723;color:#e8eff8;max-width:1250px;margin:auto;padding:25px}h1{margin-bottom:4px}small{color:#9ab0c7}button,input,select,textarea{font:inherit;padding:9px;border-radius:6px;border:1px solid #42566d;background:#17283a;color:white}button{cursor:pointer;background:#235c88}table{width:100%;border-collapse:collapse;margin-top:16px}td,th{padding:9px;border-bottom:1px solid #34475c;text-align:left;vertical-align:top}a{color:#8bd0ff}.panel{padding:16px;background:#152436;border-radius:10px;margin:14px 0}input{max-width:180px}textarea{width:95%;height:90px}#result{white-space:pre-wrap;max-height:300px;overflow:auto}label{display:inline-block;margin:4px}</style><h1>DairyForge Sales Console</h1><small>First Use first · ChemCheck second · Local-only prospect workspace</small><div class="panel"><strong>Add or update a prospect</strong><form id="lead"><label>Company <input name="company" required></label><label>Product <select name="sector"><option>First Use</option><option>ChemCheck</option></select></label><label>Contact <input name="contact"></label><label>Title <input name="title"></label><label>Phone <input name="phone"></label><label>Email <input name="email"></label><label>Website <input name="website"></label><label>Source URL <input name="source"></label><label>Status <select name="status"><option>Research</option><option>Contacted</option><option>Demo</option><option>Pilot</option><option>Customer</option></select></label><label>Notes <input name="notes"></label><button>Save</button></form></div><div class="panel"><strong>Firecrawl research</strong><p><small>Enter a public company website. Scraped text is evidence to review, not automatically verified contact data.</small></p><input id="url" placeholder="https://example.com" style="max-width:400px;width:65%"><button onclick="scrape()">Research website</button><div id="result"></div></div><div class="panel"><button onclick="download()">Export CSV</button> <label>Filter <input id="filter" oninput="render()" placeholder="Company, contact, status"></label><span id="count"></span><div style="overflow-x:auto"><table><thead><tr><th>Company</th><th>Product</th><th>Contact</th><th>Phone / email</th><th>Status</th><th>Source / notes</th></tr></thead><tbody id="body"></tbody></table></div></div><script>
let leads=[];const el=id=>document.getElementById(id);
function safe(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
async function load(){const r=await fetch('/api/leads');leads=await r.json();render()}
function render(){const f=el('filter').value.toLowerCase();const items=leads.filter(x=>Object.values(x).join(' ').toLowerCase().includes(f));el('count').textContent=' '+items.length+' prospects';el('body').innerHTML=items.map(x=>'<tr><td>'+safe(x.company)+'</td><td>'+safe(x.sector)+'</td><td>'+safe(x.contact)+'<br><small>'+safe(x.title)+'</small></td><td>'+safe(x.phone)+'<br>'+safe(x.email)+'</td><td>'+safe(x.status)+'</td><td><small>'+safe(x.source)+'</small><br>'+safe(x.notes)+'</td></tr>').join('')}
el('lead').onsubmit=async e=>{e.preventDefault();const obj=Object.fromEntries(new FormData(e.target));const r=await fetch('/api/leads',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(obj)});if(!r.ok){alert((await r.json()).error);return}e.target.reset();load()};
async function scrape(){el('result').textContent='Researching...';try{const r=await fetch('/api/research',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:el('url').value})});const d=await r.json();el('result').textContent=r.ok?(d.title+'\nSOURCE: '+d.url+'\n\n'+d.markdown):d.error}catch(e){el('result').textContent=String(e)}}
function download(){location.href='/api/export'}load();</script></html>'''
class Handler(BaseHTTPRequestHandler):
 def reply(self,obj,status=200,ctype='application/json'):
  b=(json.dumps(obj) if ctype=='application/json' else obj).encode()
  self.send_response(status);self.send_header("Content-Type",ctype+"; charset=utf-8");self.send_header("Content-Length",str(len(b)));self.end_headers();self.wfile.write(b)
 def do_GET(self):
  if self.path=='/':return self.reply(HTML,ctype='text/html')
  if self.path=='/api/leads':return self.reply(rows())
  if self.path=='/api/export':
   s=io.StringIO();w=csv.DictWriter(s,fieldnames=['company','sector','contact','title','phone','email','website','source','status','notes']);w.writeheader()
   for x in rows():w.writerow({k:x.get(k,'') for k in w.fieldnames})
   return self.reply(s.getvalue(),ctype='text/csv')
  return self.reply({'error':'Not found'},404)
 def do_POST(self):
  if self.path not in ('/api/leads','/api/research'):return self.reply({'error':'Not found'},404)
  try:
   n=int(self.headers.get('Content-Length','0'))
   if n<1 or n>20000:raise ValueError("Invalid request size")
   data=json.loads(self.rfile.read(n))
   if self.path=='/api/leads':upsert(data);return self.reply({'ok':True})
   return self.reply(research(str(data.get('url',''))))
  except Exception as e:return self.reply({'error':str(e)},400)
if __name__=='__main__':
 conn().close()
 print(f"Sales Console: http://127.0.0.1:{PORT} (Firecrawl {'enabled' if KEY else 'requires FIRECRAWL_API_KEY'})")
 ThreadingHTTPServer(('127.0.0.1',PORT),Handler).serve_forever()

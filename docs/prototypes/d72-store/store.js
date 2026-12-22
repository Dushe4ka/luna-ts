Object.assign(paths,{
 palette:'<path d="M12 3a9 9 0 1 0 0 18c4 0 0-6 4-6h2c5 0 4-12-6-12Z"/><path stroke-width="3" d="M7 11h.01M10 7h.01M15 8h.01"/>',
 workflow:'<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/><path d="M6 10v4q0 4 4 4h4M14 6h4v4"/>',
 list:'<path d="M8 5h13M8 12h13M8 19h13M3 5h.2M3 12h.2M3 19h.2"/>',
 next:'<path d="m9 6 6 6-6 6"/>',
 down:'<path d="m6 9 6 6 6-6"/>',
 home:'<path d="M20 12H4m7-7-7 7 7 7"/>',
 reset:'<path d="M4 4v6h6M4 10a8 8 0 1 1 .5 6"/>',
 plugin:'<path d="M3 9V5a2 2 0 0 1 2-2h4a3 3 0 1 0 6 0h4a2 2 0 0 1 2 2v4a3 3 0 1 0 0 6v4a2 2 0 0 1-2 2h-4a3 3 0 1 0-6 0H5a2 2 0 0 1-2-2v-4a3 3 0 1 0 0-6Z"/>'
});
const $=s=>document.querySelector(s), I=icon, find=id=>catalog.find(p=>p.id===id);
const rail=$("#rail"),bar=$("#bar"),main=$("#main"),content=$("#content"),panel=$("#panel");
const initial=()=>({links:{linear:{profiles:[0],account:0},context:{profiles:[0,2],account:0}},stars:["notion","higgsfield"],active:0,theme:"dark",list:false});
const key="luna.store.demo.v1";
let state=initial();
try{state=JSON.parse(localStorage.getItem(key))||state}catch{}
function save(){try{localStorage.setItem(key,JSON.stringify(state))}catch{}}
let tab=0,query="",slide=0,current,selected,account,view="shop",messages=[],timer;
const escapeText=str=>str.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const B=(act,body,cls="",label="",extra="")=>`<button type="button" class="${cls}" data-act="${act}" ${label?`title="${label}" aria-label="${label}"`:""} ${extra}>${body}</button>`;
const tool=(act,ic,label,cls="")=>B(act,I(ic),"tool "+cls,label);
const avatar=(n,size=28)=>`<img class="avatar" src="../../../apps/desktop/src/renderer/src/components/profile-avatars/${n}.svg" alt="" width="${size}" height="${size}">`;
const badges={todoist:["#e84636",'<svg viewBox="0 0 36 36"><path d="m0 9 9 4 20-10L9 17 0 13m0 3 9 4 20-10L9 24 0 20m0 3 9 4 20-10L9 31 0 27" fill="white"/></svg>'],higgsfield:["#ddff40",'<svg viewBox="0 0 40 40"><g stroke="#141914" stroke-width="4.5" fill="none"><path d="m8 32 9-24m4 24 9-24M8 20h23"/></g></svg>'],miro:["#ffd02f","M"],exa:["#295aff","E"],firecrawl:["#e45c21","F"],runway:["#090909","R"],n8n:["#d84a63","n8n"],zapier:["#ff5217","✳"],adobe:["#df292c","A"],tilda:["#fafafa","Ⓣ"],bitrix:["#128db0","24"],box:["#246ed6","box"],gitlab:["#ed6127","G"],ms:["#176aca","M"],context:["#1f2939","C7"]};
function logo(p){
 const mark=badges[p.id]||[p.id.startsWith("y-")?"#f43f28":"#5655bd",p.name[0]];
 return `<span aria-hidden="true" class="logo ${p.id}" style="--brand:${photos.has(p.id)?"white":mark[0]}">${photos.has(p.id)?`<img src="images/${p.id}.${p.id==="zoom"?"jpg":"png"}" alt="">`:mark[1]}</span>`
}
function tell(msg){const t=$("#toast");t.textContent=msg;t.classList.add("on");clearTimeout(timer);timer=setTimeout(()=>t.classList.remove("on"),2600)}
function nav(){
 document.documentElement.dataset.theme=state.theme;
 rail.innerHTML=`<div class="brand">${avatar(0,34)}Luna${tool("menu","sidebar","Свернуть или развернуть меню")}</div>
 ${B(view==="shop"?"chat":"shop",I("home")+"<span>"+(view==="shop"?"Вернуться в чат":"Вернуться в магазин")+"</span>","quiet")}
 <nav>${sections.map(([name,ic],i)=>`${i===3?'<h3>Категории</h3>':""}${B("nav:"+i,I(ic)+"<span>"+name+"</span>"+([1,2].includes(i)?'<small>'+(i===1?Object.keys(state.links).length:state.stars.length)+'</small>':""),view==="shop"&&tab===i?"active":"",name,view==="shop"&&tab===i?'aria-current="page"':'')}`).join("")}</nav>
 <footer>${B("demo",I("info")+"<span>Деморежим</span>","quiet","О деморежиме и сброс подключений")}
 <div>${B("profiles",avatar(state.active,32)+"<span>"+agents[state.active]+"</span>"+I("down"),"account","Сменить профиль")}${tool("theme",state.theme==="dark"?"sun":"moon","Сменить тему")}</div></footer>`
}
function render(){
 nav();
 if(view==="chat")return chat();
 bar.innerHTML=tool("menu","sidebar","Открыть меню","mobile")+`<h1>${tab?sections[tab][0]:"Магазин плагинов"}</h1>
 <label class="search">${I("search")}<input autocomplete="off" aria-label="Поиск плагинов" placeholder="Найти плагин или задачу" id="q"><kbd>⌘ K</kbd>${tool("clear","close","Очистить поиск")}</label>`;
 $("#q").value=query;
 $("#q").oninput=e=>{query=e.target.value;shelf();main.scrollTop=0};
 shelf();
}
function banner(){
 const p=find(featured[slide]);
 return `<section class="feature s${slide}" aria-label="Выбор Luna"><div class="artwork">${slide?logo(p):""}</div><div class="hero"><h2>${B("open:"+p.id,logo(p)+p.name,"featureName","О плагине "+p.name)}</h2>
 <p>${["Создавайте видео и изображения по описанию прямо в чате Luna.","Превращайте заметки со встреч в понятный план действий.","Находите документы и сравнивайте версии файлов прямо в чате."][slide]}</p>
 ${B((state.links[p.id]?"open:":"connect:")+p.id,(state.links[p.id]?"Управлять":"Подключить")+I("arrow"),"heroBtn")}</div>
 <div class="arrows">${featured.map((id,n)=>B("slide:"+n,"","dot "+(n===slide?"on":""),"Показать "+find(id).name)).join("")}
 ${tool("prev","back","Назад")}${tool("next","next","Дальше")}</div></section>`
}
function shelf(){
 const term=query.toLowerCase().trim().replaceAll("ё","е");
 $(".search").classList.toggle("dirty",!!query);
 const hits=catalog.filter(p=>(tab===0||tab===1&&state.links[p.id]||tab===2&&state.stars.includes(p.id)||p.category===tab)&&
 [p.name,p.id,p.description,p.example,sections[p.category][0],p.auth==="public"?"без входа":"",p.auth==="token"?"yandex токен":""].join(" ").toLowerCase().replaceAll("ё","е").includes(term));
 const title=term?"Результаты поиска":!tab?"Популярные":tab===1?"Мои подключения":tab===2?"Сохранённые плагины":"Плагины";
 content.innerHTML=`${!tab&&!term?banner():""}
 <div class="sub"><h2>${title}${term||tab?" <small>"+hits.length+"</small>":""}</h2><div class="views">
 ${tool("grid","grid","Плитка",state.list?"":"active")}${tool("list","list","Список",state.list?"active":"")}</div></div>
 <section class="catalog ${state.list?"list":""}">${hits.map(card).join("")}</section>
 ${hits.length?"":`<div class="empty">${I(term?"search":sections[tab][1])}<h2>${term?"Ничего не нашли":tab===1?"Пока нет подключений":"Здесь будет избранное"}</h2><p>${term?"Попробуйте поискать по задаче, например «видео» или «почта».":tab===1?"Выберите сервис в магазине.":"Откройте плагин и нажмите на звезду."}</p>${B("nav:0","Все плагины","primary")}</div>`}`;
}
function card(p){
 const linked=state.links[p.id],star=state.stars.includes(p.id);
 return `<article>${B("open:"+p.id,`${logo(p)}<span><strong>${p.name}</strong><small>${sections[p.category][0]}</small></span><p>${p.description}</p>`,"card",p.name)}
 ${tool("star:"+p.id,"star",star?"Убрать из избранного":"В избранное","fav "+(star?"gold":""))}
 <div class="bottom">${linked?B("open:"+p.id,I("check")+"Подключено","linked","Управлять подключением "+p.name):B("connect:"+p.id,I("plus")+"Подключить","add","Подключить "+p.name)}
 ${linked?B("try:"+p.id,"В чат "+I("arrow"),"chatlink"):p.auth==="public"?"<small>Без входа</small>":""}</div></article>`
}
function modal(title,inner,back=""){
 panel.innerHTML=`<div class="top">${back?tool(back,"back","Назад"):""}<h2 id="heading">${title}</h2>${tool("close","close","Закрыть")}</div>${inner}`;
 if(!panel.open)panel.showModal();
 panel.scrollTop=0;
 (panel.querySelector(".primary:not(:disabled)")||panel.querySelector("button")).focus({preventScroll:true});
}
function titleBlock(p){return `<div class="identity">${logo(p)}<div><h2>${p.name}</h2><small>${sections[p.category][0]}</small></div></div>`}
function controls(...buttons){return '<div class="actions">'+buttons.join("")+'</div>'}
function profiles(){
 return agents.map((name,n)=>B("agent:"+n,avatar(n,32)+name+(state.active===n?I("check"):""),"row")).join("");
}
const warning=p=>p.credits?"В реальном сервисе генерация расходует кредиты. Luna спросит перед запуском.":p.auth==="token"?"В реальном подключении потребуются права Яндекса. В демо используется тестовый токен.":"В деморежиме используются только примеры данных.";
function detail(){
 const p=current,link=state.links[p.id];
 const star=state.stars.includes(p.id);
 modal("О плагине",`<div class="pair">${titleBlock(p)}${tool("star:"+p.id,"star",star?"Убрать из избранного":"Добавить в избранное",star?"gold":"")}</div><p>${p.description}</p>
 <h3>Пример запроса</h3><blockquote>${p.example}</blockquote>
 ${link?`<h3>Подключено · ${p.auth==="public"?"Без входа":accounts[link.account]}</h3>${B("edit",I("people")+link.profiles.map(i=>agents[i]).join(", ")+I("next"),"row")}`:''}
 <p class="hint">${I("info")}${warning(p)}</p>
 ${link?controls(B("remove","Отключить","danger"),B("try:"+p.id,"Попробовать в чате"+I("arrow"),"primary")):controls(B("start","Подключить"+I("arrow"),"primary full"))}`)
}
const accounts=["Личный аккаунт","Рабочий аккаунт"];
function login(){
 const p=current,token=p.auth==="token";
 modal("Демонстрация входа",`<div class="connect">${avatar(0,56)}${I("arrow")}${logo(p)}</div>
 <h2 class="center">${token?p.name+" · токен":"Вход в "+p.name}</h2>
 <p class="center">${token?"Здесь можно подставить только вымышленный токен.":"Выберите пример аккаунта. При настоящем входе откроется сайт сервиса."}</p>
 ${token?B("token",I("shield")+(account===null?"Подставить демотокен":"•••••••• demo  "+I("check")),"row token"):accounts.map((name,n)=>B("login:"+n,I(n?"tasks":"personal")+name+(account===n?I("check"):""),"row "+(account===n?"chosen":""))).join("")}
 ${controls(B("fail","Отклонить","quiet"),B("permit","Продолжить","primary","",account===null?"disabled":""))}`,"detail")
}
function permissions(edit=false){
 const p=current;
 modal(edit?"Настроить доступ":"Доступ для Luna",`${titleBlock(p)}
 <h3>Что сможет Luna</h3><p>${p.scope||["","","","Читать рабочие материалы и предлагать изменения.","Передавать выбранные материалы и запрашивать результат.","Читать доступные сообщения или встречи и готовить ответы.","Отправлять поисковые запросы и читать результаты.","Запрашивать данные о проекте или документации.","Запускать выбранные действия после подтверждения."][p.category]}</p>
 <h3>Каким профилям разрешить доступ?</h3>
 <div class="choices">${agents.map((s,i)=>`<label>${avatar(i,26)}${s}<input type="checkbox" value="${i}" ${selected.includes(i)?"checked":""}></label>`).join("")}</div>
 <p class="hint">${I("shield")}${p.credits?warning(p):"Для изменений потребуется подтверждение. Демо не передаёт данные сервису."}</p>
 ${controls(B(edit?"update":"apply",edit?"Сохранить":"Разрешить и подключить","primary full"))}`,edit||p.auth==="public"?"detail":"auth");
 const update=()=>{selected=Array.from(panel.querySelectorAll("input:checked"),el=>Number(el.value));panel.querySelector(".primary").disabled=!selected.length};
 panel.querySelectorAll("input").forEach(box=>box.onchange=update);
 update()
}
function chat(){
 const list=catalog.filter(p=>state.links[p.id]?.profiles.includes(state.active));
 if(!list.includes(current))current=list[0];
 bar.innerHTML=tool("menu","sidebar","Открыть меню","mobile")+B("shop",I("home")+"Магазин плагинов","quiet")+B("profiles",avatar(state.active)+agents[state.active]+I("down"),"account");
 content.innerHTML=`<section class="chat"><div id="messages">${messages.map(m=>`<div class="user">${escapeText(m.q)}</div><div class="reply">${avatar(m.agent)}<div><strong>${agents[m.agent]} · ${m.p.name}</strong><p>${m.q===m.p.example?m.p.title:"Демонстрационный ответ"}</p>${m.p.result}${["canva","higgsfield"].includes(m.p.id)?'<img src="images/cosmos.png" alt="Пример кадра с астронавтом">':""}</div></div>`).join("")||
 `<div class="empty">${avatar(state.active,68)}<h2>${current?"Попробуйте "+current.name:"Выберите плагин"}</h2><p>${current?"Отправьте пример запроса и посмотрите, как появится ответ.":"Подключите сервис для этого профиля."}</p>${current?"":B("shop","Открыть магазин","primary")}</div>`}</div>
 ${current?`<div class="compose"><div class="pair">${logo(current)}<select id="service" aria-label="Плагин для чата">${list.map(p=>`<option value="${p.id}" ${current===p?"selected":""}>${p.name}</option>`).join("")}</select>${B("example","Пример запроса","quiet")}</div><div class="pair"><textarea rows="2" aria-label="Пример сообщения" placeholder="Напишите задачу…">${messages.length?"":current.example}</textarea>${tool("send","send","Отправить","primary")}</div></div>`:""}
 <small>Демочат · Ответы подготовлены заранее, сообщения остаются на странице</small></section>`;
 if(current){
 $("#service").onchange=e=>{current=find(e.target.value);$("textarea").value=current.example;$(".compose .logo").outerHTML=logo(current)};
 $("textarea").onkeydown=e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing){e.preventDefault();send()}};
 }
 $("#messages").scrollTop=$("#messages").scrollHeight
}
function send(consent=false){
 const q=$("textarea").value.trim();
 if(!q)return tell("Введите сообщение");
 if(current.credits&&!consent)return modal("Подтвердить генерацию?",titleBlock(current)+"<p>При реальном запуске сервис спишет кредиты. Этот пример бесплатный.</p>"+controls(B("close","Отмена","quiet"),B("confirm","Запустить демо","primary")));
 messages.push({q,p:current,agent:state.active});chat()
}
function go(){
 document.body.classList.remove("expanded");
 panel.close();render();main.scrollTop=0
}
function refresh(){save();nav();if(view==="shop")shelf()}
function act(action){
 const [kind,id]=action.split(":");
 switch(kind){
 case "menu":document.body.classList.toggle(matchMedia("(max-width: 820px)").matches?"expanded":"slim");break;
 case "demo":modal("Деморежим",`<p>Здесь можно пройти подключение от выбора сервиса до ответа в чате. Все аккаунты и разрешения вымышлены. Доступность сервисов в приложении может отличаться.</p><p>Изменения хранятся только в этом браузере. Для примера уже подключены Linear и Context7.</p>`+controls(B("reset",I("reset")+"Сбросить демо","secondary"),B("close","Понятно","primary")));break;
 case "reset":state=initial();messages=[];current=null;slide=0;save();act("nav:0");tell("Демо сброшено");break;
 case "clear":query="";$("#q").value="";shelf();$("#q").focus();break;
 case "theme":state.theme=state.theme==="dark"?"light":"dark";nav();save();break;
 case "nav":tab=Number(id);query="";view="shop";go();break;
 case "shop":view="shop";go();break;
 case "grid":case "list":state.list=kind==="list";refresh();break;
 case "prev":case "next":case "slide":slide=kind==="slide"?Number(id):(slide+(kind==="next"?1:2))%3;$(".feature").outerHTML=banner();break;
 case "star":state.stars=state.stars.includes(id)?state.stars.filter(n=>n!==id):[...state.stars,id];refresh();if(panel.open)detail();tell(state.stars.includes(id)?"Добавлено в избранное":"Убрано из избранного");break;
 case "connect":current=find(id);act("start");break;
 case "open":current=find(id);detail();break;
 case "detail":detail();break;
 case "start":selected=[state.active];account=current.auth==="token"?null:0;if(current.auth==="public")permissions();else login();break;
 case "auth":login();break;
 case "login":account=Number(id);login();break;
 case "token":account=0;login();break;
 case "fail":modal("Доступ не выдан","<p>Вход отменён. "+current.name+" не подключён. Можно выбрать другой аккаунт или вернуться в магазин.</p>"+controls(B("close","В магазин","quiet"),B("auth","Попробовать снова","primary")));break;
 case "permit":permissions();break;
 case "edit":selected=state.links[current.id].profiles.slice();account=state.links[current.id].account;permissions(true);break;
 case "apply":case "update":{
 state.links[current.id]={profiles:selected.slice(),account};refresh();
 if(kind==="update"){detail();tell("Доступ обновлён");break}
 modal("Готово",`<div class="success">${logo(current)}${I("check")}</div><h2 class="center">${current.name} подключён</h2><p class="center">Доступ в деморежиме · ${selected.map(i=>agents[i]).join(", ")}</p><blockquote>${current.example}</blockquote>`+controls(B("close","В магазин","quiet"),B("try:"+current.id,"Попробовать в чате"+I("arrow"),"primary")));break}
 case "remove":modal("Отключить "+current.name+"?","<p>Все выбранные профили потеряют доступ. История демочата сохранится.</p>"+controls(B("detail","Отмена","secondary"),B("delete","Отключить","danger")));break;
 case "delete":delete state.links[current.id];panel.close();refresh();tell(current.name+" отключён");break;
 case "profiles":modal("Активный профиль",profiles()+"<p class='hint'>В чате видны только плагины с доступом для этого профиля.</p>");break;
 case "agent":state.active=Number(id);save();go();break;
 case "try":current=find(id);if(!state.links[id].profiles.includes(state.active)){state.active=state.links[id].profiles[0];save();tell("Профиль в чате · "+agents[state.active])}
 view="chat";go();$("textarea").value=current.example;break;
 case "chat":view="chat";go();break;
 case "example":$("textarea").value=current.example;$("textarea").focus();break;
 case "send":send();break;
 case "confirm":panel.close();send(true);break;
 case "close":panel.close();break;
 }
}
document.addEventListener("click",e=>{
 const button=e.target.closest("[data-act]");if(button)act(button.dataset.act);
 if(e.target===panel){const r=panel.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)panel.close()}
});
document.addEventListener("keydown",e=>{
 if(panel.open)return;
 if(e.key==="Escape"){document.body.classList.remove("expanded");if(query&&$("#q"))act("clear")}
 if((e.metaKey||e.ctrlKey)&&e.code==="KeyK"){e.preventDefault();if(view==="chat")act("shop");$("#q").focus()}
});
render();

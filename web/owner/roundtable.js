// The scene is local vector artwork. Only numeric coordinates and palette constants
// enter the SVG templates. Names, prompts and model responses are always text nodes.
window.Roundtable = (()=>{
  let serial=0;
  const element=(tag,cls,text)=>{
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text!=null)el.textContent=text;
    return el;
  };
  function control(cls,label,click) {
    const b=element('button',cls);
    b.type='button';
    b.setAttribute('aria-label',label);
    b.onclick=click;
    return b;
  }
  function art(view,markup) {
    const unique='rt'+(++serial)+'-';
    const xml='<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" viewBox="'+view+'" fill="none">'+markup.replaceAll('PREFIX',unique)+'</svg>';
    return document.importNode(new DOMParser().parseFromString(xml,'image/svg+xml').documentElement,true);
  }
  const rect=(x,y,w,h,r,fill)=>'<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" rx="'+r+'" fill="'+fill+'"/>';
  const range=(n,fn)=>Array.from({length:n},(_,i)=>fn(i)).join('');
  const grad=(id,a,b)=>'<linearGradient id="PREFIX'+id+'" x2="0" y2="1"><stop stop-color="'+a+'"/><stop offset="1" stop-color="'+b+'"/></linearGradient>';
  const colors=['#ffba65','#74d9ce','#e59489','#ae9cff','#8cc2ff','#d8e884','#f9a2cd'];
  const drink=(x,y,color)=>`<g transform="translate(${x} ${y})">
    <ellipse rx="23" ry="8" cy="16" fill="#132831" opacity=".46"/>
    <path d="M9-3Q27-6 21 6Q19 11 10 10" stroke="${color}" stroke-width="5"/>
    <path d="M-13-6L-11 11 Q0 20 11 11L13-6Z" fill="${color}"/>
    <ellipse rx="13" ry="5" cy="-6" fill="#f2e6c8"/><ellipse rx="10" ry="3.6" cy="-5" fill="#673c31"/>
    <path class="rt-steam" d="M-4-13q4-5 0-11t1-11M3-14q4-6 0-11" stroke="white" stroke-linecap="round" stroke-width="2"/>
  </g>`;
  const plant=(x,y,s)=>`<g transform="translate(${x} ${y}) scale(${s})">
    ${range(7,i=>`<g transform="rotate(${-61+i*20}) scale(${i%2?.79:1})">
      <path d="M0 0Q-10-55 0-120" stroke="#32877b" stroke-width="4"/>
      <path d="M-2-36C-44-57-24-113 1-130C12-98 33-68-2-36" fill="${['#247969','#359c87','#4db491'][i%3]}"/>
      <path d="M-2-38L1-116" stroke="#86cf9a" stroke-width="2" opacity=".55"/></g>`)}
    <path d="M-36-8H36L27 44Q0 55-27 44Z" fill="#ce785b"/>
    <path d="M5-6H36L27 44Q12 49-4 48Z" fill="#984f47"/>
    ${rect(-40,-16,80,16,5,'#e6946f')}</g>`;
  function room() {
    return art('0 0 1000 480',`
      <defs>
        ${grad('wall','#152032','#364152')}${grad('sky','#273e73','#c38590')}${grad('floor','#26333f','#16222e')}
        ${grad('edge','#d08a50','#734134')}${grad('top','#4b9089','#28565b')}
        <radialGradient id="PREFIXglow"><stop stop-color="#ffc876" stop-opacity=".5"/><stop offset="1" stop-color="#ffae64" stop-opacity="0"/></radialGradient>
        <clipPath id="PREFIXwindow"><rect x="210" y="0" width="580" height="210" rx="12"/></clipPath>
      </defs>
      ${rect(0,0,1000,480,0,'url(#PREFIXwall)')}
      ${rect(196,-20,608,244,13,'#101c2a')}
      <g clip-path="url(#PREFIXwindow)">
      ${rect(210,0,580,214,0,'url(#PREFIXsky)')}
      <circle cx="602" cy="47" r="21" fill="#ffe8b3"/>
      <circle cx="602" cy="47" r="76" fill="url(#PREFIXglow)" opacity=".47"/>
      ${range(30,i=>`<circle class="rt-star" cx="${217+(i*137)%563}" cy="${(i*47)%106+3}" r="${1+i%3*.46}" fill="#fcead5"/>`)}
      <path d="M210 142L300 85L337 118L413 93L494 139L592 101L644 129L751 78L804 129V236H200Z" fill="#675a7a"/>
      ${range(21,i=>{const y=90+(i*29)%77,x=202+i*29;return rect(x,y,34,130,2,i%2?'#394969':'#293958')+range(8,j=>rect(x+6+j%2*12,y+10+Math.floor(j/2)*13,5,6,1,(i+j*3)%5<2?'#e8b079':'#546180'));})}
      ${range(3,i=>rect(348+i*147,0,9,214,0,'#192b40'))}
      ${rect(210,74,580,6,0,'#192b40')}
      </g>
      ${rect(0,238,1000,242,0,'url(#PREFIXfloor)')}
      ${range(13,i=>`<path d="M${i*91-50} 238L${(i-6)*150+500} 480" stroke="#5a6067" opacity=".23"/>`)}
      <path d="M0 311H1000M0 416H1000" stroke="#546173" opacity=".17"/>
      ${rect(818,30,157,142,6,'#132131')}${rect(825,37,143,128,4,'#936953')}
      ${range(6,i=>`<g transform="translate(${839+i%3*43} ${51+Math.floor(i/3)*55}) rotate(${i%2?6:-5})">
        ${rect(0,0,32,36,1,colors[i])}${rect(6,9,20,2,1,'#826e70')}${rect(6,16,14,2,1,'#826e70')}<circle cx="16" cy="2" r="3" fill="#e4d8ca"/></g>`)}
      ${rect(23,29,147,159,3,'#101d2b')}
      ${range(2,j=>range(7,i=>rect(31+i*18,88+j*78-(i*19)%27,14,27+(i*19)%27,2,['#614e5f','#aa6853','#44606d','#a18156'][i%4])+rect(34+i*18,102+j*78,8,4,1,'#e1b88c'))+rect(20,114+j*78,153,8,2,'#825c49'))}
      ${plant(55,269,.86)}${plant(956,260,.72)}
      ${[288,712].map(x=>`<g transform="translate(${x} 49)">
        <circle r="115" fill="url(#PREFIXglow)"/><path d="M0-60V-15" stroke="#0c1621" stroke-width="4"/>
        ${rect(-9,-23,18,16,4,'#eb9c55')}<path d="M-38 7L-18-13Q0-23 18-13L38 7Z" fill="#192737"/>
        <ellipse cy="7" rx="38" ry="6" fill="#ffbe61"/><ellipse cy="7" rx="25" ry="4" fill="#fff5bd"/>
      </g>`).join('')}
      <ellipse cx="500" cy="374" rx="396" ry="110" fill="#0d1824" opacity=".56"/>
      <ellipse cx="500" cy="339" rx="342" ry="126" fill="#101c28"/>
      <ellipse cx="500" cy="326" rx="341" ry="125" fill="url(#PREFIXedge)"/>
      <ellipse cx="500" cy="309" rx="341" ry="126" fill="#e6ad67"/>
      <ellipse cx="500" cy="310" rx="332" ry="119" fill="#92573c"/>
      <ellipse cx="500" cy="309" rx="320" ry="112" fill="url(#PREFIXtop)"/>
      <ellipse cx="500" cy="309" rx="308" ry="104" stroke="#b0ddd3" stroke-width="2" opacity=".38"/>
      <g transform="translate(500 335) rotate(-5)"><ellipse cy="6" rx="88" ry="29" fill="#132d39" opacity=".32"/>
        ${rect(-67,-28,134,56,4,'#faf0d3')}${rect(-63,-24,58,48,3,'#fff9e5')}
        <path d="M0-26V26" stroke="#caaa89" stroke-width="2"/>
        ${range(4,i=>rect(-52,-16+9*i,i===3?24:40,3,1,'#b2ae9c'))}
        <path d="M14 14l9-11 6 5 17-21M35-13H46V-3" stroke="#438478" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
      </g>
      ${drink(318,322,'#f3b775')}${drink(669,330,'#e9ddd7')}
      <g transform="rotate(11 607 317)">${rect(590,307,35,31,3,'#fac86a')}${rect(598,316,19,2,1,'#d08b52')}${rect(598,322,14,2,1,'#d08b52')}</g>
      <path d="M566 370l45-12" stroke="#f2ac66" stroke-width="6" stroke-linecap="round"/>
      <g opacity=".6">${plant(14,476,1.2)}${plant(991,494,1.25)}</g>`);
  }
  function portrait(index) {
    const hair=['#32273b','#542d2a','#1d2c42','#774036','#263243','#4c2e26','#3f3355'][index%7];
    const skin=['#f7c194','#bc7556','#efaf7f','#ffd4aa','#ce8a67','#ffd0a2','#edb28c'][index%7];
    const shirt=colors[index%7],style=index%5;
    const fringe=[
      'M29 62Q10 30 41 21Q40 12 34 10Q55 6 66 16Q99 2 109 27Q126 36 109 67L100 43Q79 27 60 43Q46 51 36 48Z',
      'M27 73Q10 17 65 14Q126 6 113 78L104 66L102 45Q83 50 61 32Q52 51 34 55Z',
      'M28 63Q17 50 24 37Q14 14 42 17Q48 0 69 14Q88 0 97 20Q124 13 119 42Q124 53 111 67L105 47Q94 51 86 40Q63 58 46 41L33 51Z',
      'M25 74Q10 38 39 19Q72-6 103 21Q125 40 113 80L102 58L98 47Q77 45 61 30Q55 52 34 60L30 78Z',
      'M28 65L21 43Q18 18 41 19Q59-1 98 15L94 7Q132 18 110 67L102 49L97 36Q70 51 37 41Z'
    ][style];
    return art('0 0 140 156',`
      <rect x="9" y="72" width="122" height="77" rx="28" fill="#1e303e" stroke="#557283" stroke-width="5"/>
      <g class="rt-body">
      ${style===1||style===3?`<rect x="22" y="37" width="96" height="85" rx="33" fill="${hair}"/>`:''}
      <path d="M14 142Q15 98 56 96H84Q125 98 126 142Z" fill="${shirt}"/>
      <path d="M20 137L39 116L43 140H96L99 115L120 137" fill="#142339" opacity=".16"/>
      <path d="M49 99L70 119L91 99" fill="#fff2d1"/>
      <rect x="58" y="82" width="24" height="26" rx="10" fill="${skin}"/>
      <g class="rt-head">
      ${style===1?'<circle cx="83" cy="20" r="19" fill="'+hair+'"/>':''}
      <circle cx="31" cy="66" r="10" fill="${skin}"/><circle cx="109" cy="66" r="10" fill="${skin}"/>
      <rect x="30" y="20" width="80" height="80" rx="36" fill="${skin}"/>
      <path d="${fringe}" fill="${hair}"/>
      <path d="M41 29Q57 15 79 23" stroke="white" stroke-width="6" opacity=".10" stroke-linecap="round"/>
      <g class="rt-eyes" fill="#302432"><ellipse cx="54" cy="65" rx="4.1" ry="5.5"/><ellipse cx="86" cy="65" rx="4.1" ry="5.5"/></g>
      <g stroke="${hair}" stroke-width="3" stroke-linecap="round"><path d="M48 55Q54 52 59 55M81 55Q86 52 92 55"/></g>
      ${style===0||style===2?'<g stroke="#303043" stroke-width="3.5"><circle cx="53" cy="66" r="13"/><circle cx="87" cy="66" r="13"/><path d="M66 65h8M40 63l-9-4M100 63l9-4"/></g>':''}
      <g fill="#ed765d" opacity=".44"><ellipse cx="43" cy="76" rx="7" ry="3"/><ellipse cx="97" cy="76" rx="7" ry="3"/></g>
      <path class="rt-mouth" d="M63 82Q70 89 77 82" stroke="#763932" stroke-width="3" stroke-linecap="round"/>
      ${style===4?'<path d="M28 63Q22 9 70 10Q118 9 112 63" stroke="#7590ac" stroke-width="8"/><g fill="#435978"><rect x="16" y="51" width="18" height="32" rx="8"/><rect x="106" y="51" width="18" height="32" rx="8"/></g>':''}
      </g>
      <g class="rt-arm"><path d="M25 129L43 139" stroke="${shirt}" stroke-width="22" stroke-linecap="round"/>
      <ellipse cx="46" cy="137" rx="13" ry="9" fill="${skin}"/></g>
      <ellipse cx="98" cy="137" rx="13" ry="9" fill="${skin}"/>
      </g>`);
  }
  const places={
    2:[[31,38],[69,38]],
    3:[[50,27],[21,52],[79,52]],
    4:[[36,29],[64,29],[15,58],[85,58]],
    5:[[50,26],[29,35],[71,35],[15,61],[85,61]],
  };
  const portraits=new Map();
  function roster(people) {
    const ids=new Set(people.map(p=>p.id));
    for(const id of portraits.keys())if(!ids.has(id))portraits.delete(id);
    const assigned=new Set(portraits.values());
    for(const p of people) {
      if(portraits.has(p.id))continue;
      let n=Array.from(p.name).reduce((sum,c)=>sum+c.codePointAt(0),0)%7;
      while(assigned.size<7 && assigned.has(n))n=(n+1)%7;
      portraits.set(p.id,n);
      assigned.add(n);
    }
  }
  const faceIndex=person=>portraits.get(person.id) ?? 0;
  function scene(people,options={}) {
    const wrap=element('div','rt-scene');
    wrap.dataset.count=people.length;
    const background=room();background.classList.add('rt-interior');
    wrap.append(background);
    const buttons=[];
    people.forEach((p,i)=>{
      const [x,y]=places[people.length][i];
      const title=p?.name || (i?'邀请成员':'邀请主持人');
      const b=control('rt-person',title,()=>options.pick?.(i));
      b.style.left=x+'%'; b.style.top=y+'%';
      b.style.setProperty('--rt-delay',(-i*1.37)+'s');
      b.dataset.side=x<40?'left':x>60?'right':'middle';
      b.dataset.index=String(i);
      b.dataset.filled=String(Boolean(p));
      const figure=element('span','rt-figure');
      if(p) {
        figure.append(portrait(faceIndex(p)));
        const wave=element('span','rt-wave');
        wave.setAttribute('aria-hidden','true');
        wave.append(element('i'),element('i'),element('i'));
        figure.append(wave);
      } else figure.append(element('span','rt-empty','＋'));
      const tag=element('span','rt-name',title);
      if(!i)tag.prepend(element('span','rt-host','★ '));
      b.append(figure,tag);
      b.title=title+(i?'':' · 主持人')+(p?.perspective?' · '+p.perspective:'');
      if(options.drop) {
        b.ondragover=event=>{event.preventDefault();b.classList.add('rt-over');};
        b.ondragleave=()=>b.classList.remove('rt-over');
        b.ondrop=event=>{event.preventDefault();b.classList.remove('rt-over');options.drop(i,event.dataTransfer.getData('application/x-perpetua-seat'));};
      }
      buttons.push(b);wrap.append(b);
    });
    function spotlight(index,talk=false) {
      buttons.forEach((b,i)=>{
        b.setAttribute('aria-pressed',String(i===index));
        b.classList.toggle('rt-speaking',i===index && talk);
      });
    }
    spotlight(options.selected??-1);
    return {wrap,spotlight,buttons};
  }

  function discussion(row,round) {
    const box=element('section','rt-stage');
    const lines=[];
    const add=(index,label,text,extra)=>{if(text)lines.push({index,label,text,extra});};
    const names=list=>list.map(i=>row.panel[i]?.name).filter(Boolean).join('、');
    if(round.record) {
      // Workshop rooms replay the shared record in the order it was actually spoken.
      for(const e of round.record) {
        if(e.kind==='frame') add(0,'开场',e.value.goal,e.value.assumptions.join(' · '));
        else if(e.kind==='voice') add(e.seat,'独立观点',e.value.insight,[e.value.reason,e.value.question].join('\n'));
        else if(e.kind==='facilitate') add(0,e.value.action==='call'?'请 '+names(e.value.seats)+' 回应':e.value.action==='ask'?'问你':'准备收尾',e.value.question,e.value.reason);
        else if(e.kind==='reply') add(e.seat,e.value.pass?'无新增':e.value.to.length?'回应 '+names(e.value.to):'公开回应',e.value.pass?e.value.reason:e.value.point,e.value.pass?'':e.value.reason);
        else if(e.kind==='summary') add(0,'本轮小结',e.value.takeaway,e.value.next);
      }
    } else {
      add(0,'开场',round.frame?.goal,round.frame?.assumptions.join(' · '));
      for(const {seat,value} of round.voices)add(seat,'观点',value.insight,[value.reason,value.question].join('\n'));
      add(round.challenge?.seat??1,round.challenge?.seat!=null?'复核退回':'换个角度',round.challenge?.tension,round.challenge?.alternative);
      add(0,'本轮小结',round.minutes?.takeaway,round.minutes?.next);
    }
    const numbered=/^(voice|reply|audit)\d$/.test(row.stage);
    const active=numbered?Number(row.stage.slice(-1)):['challenge','first','checkA','rebut'].includes(row.stage)?1:['second','checkB','fact'].includes(row.stage)?2:0;
    const working=row.active&&!row.error&&row.stage!=='cancelled';
    let timer,position=-1;
    const {wrap,spotlight,buttons}=scene(row.panel,{pick:i=>{
      stop();
      const matches=lines.map((v,j)=>v.index===i?j:-1).filter(j=>j>=0);
      const next=matches[(matches.indexOf(position)+1)%matches.length];
      if(next!=null) show(next);
      else {
        position=-1;spotlight(i);
        display(i,'等待观点',row.error||row.stage==='cancelled'?'这一轮尚未收到这位成员的观点。':'还在等这位成员的回复。');
      }
    }});
    const bubble=element('div','rt-bubble'),caption=element('div','rt-caption'),phrase=element('p'),more=element('details');
    bubble.setAttribute('aria-live','polite');
    bubble.append(caption,phrase);
    const toolbar=element('div','rt-toolbar');
    const status=element('span','rt-status',row.error||row.workshop?.paused?'已暂停':row.stage==='cancelled'?'已结束':row.stage==='clarify'?'等你回答':row.decision?'待你决定':round.minutes?'本轮已结束':working?'正在发言':'等待下一步');
    const back=control('rt-arrow','上一条观点',()=>{stop();show(position<1?lines.length-1:position-1);});
    const forward=control('rt-arrow','下一条观点',()=>{stop();show((position+1)%lines.length);});
    const play=control('rt-play','回放讨论',()=>{
      if(timer){stop();return;}
      play.textContent='Ⅱ  暂停';play.setAttribute('aria-label','暂停回放');
      show(0);
      const advance=()=>{
        if(!box.isConnected || position+1>=lines.length){stop();return;}
        show(position+1);
        timer=setTimeout(advance,duration());
      };
      timer=setTimeout(advance,duration());
    });
    const counter=element('span','rt-count');
    const duration=()=>Math.min(9000,Math.max(3400,(lines[position]?.text.length||0)*160));
    const stop=()=>{clearTimeout(timer);timer=undefined;play.textContent='▶  回放讨论';play.setAttribute('aria-label','回放讨论');};
    function display(index,label,text,extra) {
      const person=row.panel[index];
      caption.replaceChildren(element('strong','',person.name),element('small','',person.perspective+' · '+label));
      phrase.textContent=text;
      more.replaceChildren();
      more.open=false;
      more.hidden=!extra && text.length<=68;
      if(!more.hidden) more.append(element('summary','',text.length>68?'展开完整发言':'展开补充'),element('p','',[text.length>68?text:'',extra].filter(Boolean).join('\n')));
      bubble.dataset.from=buttons[index].dataset.side;
      counter.textContent=position>=0?(position+1)+' / '+lines.length:'';
      for(const b of buttons)b.classList.toggle('rt-listen',b.dataset.index!==String(index));
      if(!matchMedia('(prefers-reduced-motion: reduce)').matches) bubble.animate([{transform:'translateY(6px)'},{transform:'translateY(0)'}],{duration:230});
    }
    function show(n) {
      if(!lines[n])return;
      position=n;
      const {index,label,text,extra}=lines[n];
      buttons.forEach(b=>b.classList.remove('rt-thinking'));
      spotlight(index,true);
      display(index,label,text,extra);
    }
    if(lines.length<2)play.hidden=true;
    stop();back.textContent='‹';forward.textContent='›';
    back.disabled=forward.disabled=play.disabled=lines.length<2;
    more.ontoggle=()=>{if(more.open)stop();};
    toolbar.append(status,counter,back,play,forward);
    wrap.append(bubble);
    box.append(wrap,toolbar,more);
    if(working || !lines.length){
      spotlight(active,false);
      if(working)buttons[active].classList.add('rt-thinking');
      display(active,row.error?'暂停':working?'思考中':'准备中',row.error?'本轮暂时停在这里。':row.stage==='cancelled'?'讨论已结束。':working?'正在整理思路…':'正在等待下一步。');
    }else show(lines.length-1);
    return box;
  }

  // This is a local invitation draft, never a model call or a work order.
  function invitation(text,people,projects) {
    const line=text.trim();
    if(!line || /^(?:如何|怎么|为什么|能否|别|取消|不要|不用|先不|不想|假如|如果)|(?:不要|别|不用|不想|取消|先不|暂不)(?:再|去)?(?:开|召开|召集|组织|邀请)|(?:不必|暂缓|不需要|不打算|禁止|拒绝)(?:开|召开|召集|组织)|(?:怎么|如何)(?:开|召开|召集|组织)/.test(line))return;
    if(/^(?:你|秘书)?(?:可以|能|会不会|能不能|支持).*[?？]$/.test(line))return;
    const meeting=/(?:召开|开|组织|安排|发起|举办)(?:一?个|一?场|一?次)?(?:产品|技术|项目|团队|专题|方案|线上)?(?:研讨会|讨论会|头脑风暴|碰头会|评审会|会议|会吧|会来|会讨论|会聊|会(?=[，。！、 \t]|$))|(?:召集|邀请|请|叫上).{1,90}(?:开会|出席|参会|一起讨论)/;
    if(!meeting.test(line))return;
    const subject=/写稿|文章|公众号|选题|内容创作/.test(line)?'content':/增长|运营|转化/.test(line)?'growth':/维护|故障|运维/.test(line)?'upkeep':/交互|产品|体验|界面|功能/.test(line)?'product':'idea';
    const names=new Map();
    for(const p of people) {
      const name=p.name.trim().toLowerCase();
      if(!names.has(name))names.set(name,[]);
      names.get(name).push(p);
    }
    // A name in the topic alone is not a request to invite that colleague.
    const topicMarker=/(?:聊聊|聊一下|议题是|主题是|讨论一下|讨论下|一起讨论|讨论(?!会)|主题[：:])\s*[：:]?\s*(.+)$/;
    const topicMatch=topicMarker.exec(line);
    const address=topicMatch ? line.slice(0,topicMatch.index) : line;
    const normalized=address.toLowerCase();
    const matches=[],ambiguities=[];
    const ranges=[];
    for(const [name,group] of [...names.entries()].sort(([a],[b])=>b.length-a.length)){
      if(!name)continue;
      let start=normalized.indexOf(name);
      if(name==='秘书' && /^(?:秘书|@秘书)[，,：: ]/.test(line))start=normalized.indexOf(name,4);
      while(start>=0) {
        const end=start+name.length;
        if(!ranges.some(([a,b])=>a<end&&b>start) &&
            !(/^[a-z0-9]/.test(name)&&/[a-z0-9]/.test(normalized[start-1]||'')) &&
            !(/[a-z0-9]$/.test(name)&&/[a-z0-9]/.test(normalized[end]||''))) {
          ranges.push([start,end]);
          if(/(?:不邀请|别叫|不要叫|不叫|除去|除了|不含|不包括|不要让|排除)\s*@?$/.test(normalized.slice(0,start)))break;
          if(group.length!==1||!group[0].kind) ambiguities.push(group[0].name);
          else matches.push({start,person:group[0]});
          break;
        }
        start=normalized.indexOf(name,start+1);
      }
    }
    matches.sort((a,b)=>a.start-b.start);
    const host=matches.find(m=>address.includes(m.person.name+'主持')||address.includes(m.person.name+'来主持')||address.includes('主持人是'+m.person.name));
    if(host)matches.unshift(...matches.splice(matches.indexOf(host),1));
    const related=projects.filter(p=>p.title && line.includes(p.title) && p.state==='active' && p.departmentStatus?.stoppedAt==null);
    const explicit=address.match(/(?:邀请|叫上|指定|召集|请|让|带上)\s*([^，,。；：:]+?)(?:出席|参会|参加|一起|来讨论|讨论|开会|到场|[，。；：:]|$)/);
    const unknown=explicit ? explicit[1].split(/[、和与及\s]+/).map(s=>s.replace(/^@/,'')).filter(n=>n && !names.has(n.toLowerCase()) && !['大家','团队','同事'].includes(n)) : [];
    const topic=topicMatch?.[1];
    return {subject,topic,project:related.length===1?related[0].id:undefined,people:matches.map(m=>m.person),ambiguities,unknown};
  }
  return {scene,discussion,invitation,portrait,faceIndex,roster};
})();

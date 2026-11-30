import {el, icon, action} from './dom.mjs'
import {amount, count, aggregateBasis, chartLayout, cellSlices} from './model.mjs'

const PAGE = 48
const cell = 7, fill = 5.5

function keyStyle(key,labels) {
  return Object.keys(labels).indexOf(key) % 5
}

export function swatch(key,labels) {
  const node = el('i',{'aria-hidden':true,class:'swatch pattern-'+keyStyle(key,labels)})
  node.style.setProperty('--swatch','var(--'+key+')')
  return node
}

export function legend(keys, labels) {
  return el('div',{class:'legend','aria-label':'Условные обозначения'},keys.map(key=>
    el('span',{class:'legend-item'},swatch(key,labels),labels[key])))
}

function paint(canvas, step, layout) {
  const width = layout.lanes * cell, height = layout.rows * cell
  const ratio = Math.max(1, window.devicePixelRatio || 1)
  canvas.width=Math.ceil(width*ratio); canvas.height=Math.ceil(height*ratio)
  canvas.style.width=width+'px'; canvas.style.height=height+'px'
  const ctx=canvas.getContext('2d')
  if(!ctx) return
  ctx.scale(ratio,ratio)
  const colors=getComputedStyle(document.documentElement)
  const palette = Object.fromEntries(step.entries.map(([key])=>[key, colors.getPropertyValue('--'+key).trim()]))
  const cells = Math.ceil(step.sum/layout.unit)
  for (let n=0;n<cells;n++) {
    const x=(n%layout.lanes)*cell, y=(layout.rows-1-Math.floor(n/layout.lanes))*cell
    for (const {key, size, offset} of cellSlices(step.entries,layout.unit,n)) {
      const top = y + fill*(1-offset-size), h = fill*size
      ctx.fillStyle=palette[key]; ctx.fillRect(x,top,fill,h)
      const type=keyStyle(key,layout.labels)
      if (type && h>=2) {
        ctx.save(); ctx.beginPath();ctx.rect(x,top,fill,h);ctx.clip()
        ctx.strokeStyle='rgba(0,0,0,.35)';ctx.fillStyle=ctx.strokeStyle;ctx.lineWidth=1
        ctx.beginPath()
        if(type===1) {ctx.moveTo(x,top+4);ctx.lineTo(x+4,top)}
        if(type===2) {ctx.moveTo(x,top+2);ctx.lineTo(x+fill,top+2)}
        if(type===3) ctx.fillRect(x+2,top+2,1,1)
        if(type===4) {ctx.moveTo(x+2,top);ctx.lineTo(x+2,top+h)}
        ctx.stroke();ctx.restore()
      }
    }
  }
}

export function chart({steps,labels,selected,page,setPage,onSelect,key,title}) {
  if (!steps.length) return el('div',{class:'empty subtle'},'Нет шагов с доступной историей.')
  const parent=document.querySelector('.chart-side')
  const approximate = window.innerWidth>820 ? Math.min(1450,window.innerWidth)*.38-35 : window.innerWidth-40
  const width=parent?.clientWidth ? parent.clientWidth-parseFloat(getComputedStyle(parent).paddingRight) : approximate
  const layout=chartLayout(steps,labels,width,window.innerWidth<=820?10:18)
  const maxPage=Math.floor((steps.length-1)/PAGE)
  const currentPage=Math.min(page??0,maxPage)
  const grid=el('div',{class:'grid',role:'group','aria-label':title})
  const readout=el('p',{class:'chart-readout'})
  const pageSteps=layout.steps.slice(currentPage*PAGE,(currentPage+1)*PAGE)
  const active = pageSteps.find(s=>s.id===selected) || pageSteps[0]
  const buttons=[]
  const activateReadout = (step, specific=null) => {
    const info=specific? specific : (step.basis || aggregateBasis(step.totals))
    readout.textContent=step.label+' · '+amount(step.totals,'ток.')+' · '+info
  }
  function focusStep(index) {
    buttons.forEach((b,i)=>b.tabIndex=i===index?0:-1)
    buttons[index]?.focus({preventScroll:true})
    buttons[index]?.scrollIntoView({block:'nearest',inline:'nearest'})
  }
  pageSteps.forEach((step,i)=>{
    const caption=step.label+' · '+amount(step.totals,'ток.')+' · '+(step.basis || aggregateBasis(step.totals))
    const breakdown=step.entries.map(([k,n])=>[labels[k]+' '+count(n),step.basisByKey?.[k]].filter(Boolean).join(' · ')).join(', ')
    const description=[caption,breakdown,step.stage].filter(Boolean).join(' · ')
    const canvas=el('canvas',{'aria-hidden':'true'})
    paint(canvas,step,layout)
    const item=action(key+'-'+step.id,[canvas,el('span',{},String(step.number))],()=>onSelect(step.id),{
      class:'map-step'+(step.boundary?' boundary':''),title:description,
      'aria-label':description,'aria-current':step.id===selected?'true':'false',
      tabindex:step===active?0:-1,
      onfocus:()=>activateReadout(step), onpointerleave:()=>activateReadout(active),
      onkeydown:event=>{
        let index
        if (event.key==='ArrowLeft') index=i-1
        if (event.key==='ArrowRight') index=i+1
        if (event.key==='Home') index=0
        if (event.key==='End') index=pageSteps.length-1
        if(index===undefined) return
        event.preventDefault()
        if(index<0 && currentPage>0) setPage(currentPage-1,'last')
        else if(index>=buttons.length && currentPage<maxPage) setPage(currentPage+1,'first')
        else focusStep(Math.max(0,Math.min(buttons.length-1,index)))
      }
    })
    item.addEventListener('pointermove',event=>{
      const rect=canvas.getBoundingClientRect()
      const cx=event.clientX-rect.left, cy=event.clientY-rect.top
      const col=Math.floor(cx/cell), row=layout.rows-1-Math.floor(cy/cell)
      if (col<0 || col>=layout.lanes || row<0 || row>=layout.rows) {activateReadout(step);return}
      const slices=cellSlices(step.entries,layout.unit,row*layout.lanes+col)
      if (!slices.length) {activateReadout(step);return}
      const info=slices.map(s=>[labels[s.key]+' '+count(step.values[s.key]),step.basisByKey?.[s.key]].filter(Boolean).join(' · ')).join(', ')
      activateReadout(step,info+' · '+(step.basis||aggregateBasis(step.totals)))
    })
    buttons.push(item);grid.append(item)
  })
  activateReadout(active)
  const scale=el('span',{class:'scale'},'1 ячейка = '+count(layout.unit)+' ток.')
  const footer=el('div',{class:'grid-footer'},scale)
  if (maxPage>0) footer.append(el('div',{class:'controls'},
    action(key+'-back',icon('prev'),()=>setPage(currentPage-1),{class:'pill-button','aria-label':'Предыдущие столбцы',disabled:currentPage===0}),
    el('span',{class:'meta'},(currentPage*PAGE+1)+'–'+Math.min(steps.length,(currentPage+1)*PAGE)+' из '+steps.length),
    action(key+'-forward',icon('next'),()=>setPage(currentPage+1),{class:'pill-button','aria-label':'Следующие столбцы',disabled:currentPage===maxPage})))
  return el('figure',{'aria-label':title},el('div',{class:'grid-scroll',key:key+'-scroll','data-scroll':'true'},grid), footer, legend(layout.present,labels),readout)
}
export const pageForStep = (steps,id)=>Math.floor(Math.max(0,steps.findIndex(s=>s.id===id))/PAGE)

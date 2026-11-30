export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key,value] of Object.entries(attrs)) {
    if (value == null) continue
    if (key === 'class') node.className = value
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
    else if (key === 'key') node.dataset.key = value
    else if (key === 'disabled') node.disabled = value
    else node.setAttribute(key, value)
  }
  for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child)
  return node
}

const paths = {
  folder:'M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
  grid:'M3 20h18M5 17v-5h3v5Zm6 0V4h3v13Zm6 0V8h3v9Z',
  link:'M5 19 19 5M8 5h11v11', prev:'m14 18-6-6 6-6', next:'m10 18 6-6-6-6', down:'m6 9 6 6 6-6',
  clock:'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-15v5l3 2',
  info:'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-12v7m0-11v1',
  layers:'m3 8 9-5 9 5-9 5-9-5Zm0 4 9 5 9-5m-18 4 9 5 9-5',
  history:'M3 12a9 9 0 1 1 2.6 6.4M3 5v7h7m2-5v5l3 2',
  controls:'M3 7h8m4 0h6M3 17h2m4 0h12M11 4h4v6h-4Zm-6 10h4v6H5Z',
  calendar:'M4 5h16v16H4Zm0 5h16M8 3v4m8-4v4',
  branch:'M6 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm12 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM6 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm0 0V8m0 7c5 0 12-1 12-7'
}

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns,'svg')
  for (const [k,v] of Object.entries({viewBox:'0 0 24 24',class:'glyph',fill:'none',stroke:'currentColor','stroke-width':1.7,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':true})) svg.setAttribute(k,v)
  const path = document.createElementNS(ns,'path')
  path.setAttribute('d',paths[name])
  svg.append(path)
  return svg
}

export function action(key, label, run, opts={}) {
  return el('button',{type:'button',key,onclick:run,...opts},label)
}

export const notice = (text, problem=false) => el('p',{class:'notice'+(problem?' problem':'')},icon('info'),text)
export const empty = (title,text) => el('section',{class:'empty'},el('h2',{},title),el('p',{class:'note'},text))
export const label = text => el('span',{class:'label'},text)
export const meta = text => el('span',{class:'meta'},text)

export function select(key, options, selected, onChange, title) {
  const node = el('select',{key,'aria-label':title,title,onchange:event=>onChange(event.target.value)})
  for (const [id,name] of options) node.append(el('option',{value:id},name))
  if (selected != null) node.value=selected
  return node
}

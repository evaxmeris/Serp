// Exercise the tree's own checkbox callbacks without DOM or real role assignments.
jest.mock('react',()=>({...jest.requireActual('react'),useState:jest.fn(),useEffect:jest.fn()}))
const React=require('react')
const Tree=require('@/components/permission-tree/PermissionTree').default
test('ad module selection preserves separately chosen account scopes',()=>{
 const permissions=['ads:view','ads:admin','ads:account:a','ads:account:b'].map(name=>({name,id:name,displayName:name,module:'ads'}))
 let tree=[],ids=['ads:account:b']
 function click(label){
  React.useState.mockImplementation(initial=>[initial,()=>{}]).mockImplementationOnce(()=>[tree,value=>tree=value])
  React.useEffect.mockImplementation(fn=>fn())
  const root=Tree({permissions,selectedIds:ids,onChange:value=>ids=value})
  const find=node=>{
    if(Array.isArray(node))return node.map(find).find(Boolean)
    if(!node?.props)return
    if(node.props['aria-label']==='选择 '+label)return node.props
    return find(node.props.children)
  }
  if(!label)return
  const props=find(root)
  props.onCheckedChange(!props.checked)
 }
 click()
 click('广告管理')
 expect(ids).toEqual(['ads:account:b','ads:view','ads:admin'])
 click('广告管理')
 expect(ids).toEqual(['ads:account:b'])
 click('广告账户范围（逐项选择）')
 expect(ids).toEqual(['ads:account:b'])
 click('ads:account:a')
 expect(ids).toEqual(['ads:account:b','ads:account:a'])
})

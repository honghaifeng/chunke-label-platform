const MAJOR_DIALECTS = [
  '北京官话', '东北官话', '冀鲁官话', '胶辽官话', '中原官话', '兰银官话', '西南官话', '江淮官话',
  '吴语', '湘语', '赣语', '客家话', '闽东语', '闽南语', '闽北语', '闽中语', '莆仙语', '粤语', '徽语', '晋语', '平话'
].map(value => ({ label: value, value }))

const REGION_DIALECTS = {
  '北京市': [{ label: '北京话（北京官话）', value: '北京官话' }],
  '天津市': [{ label: '天津话（冀鲁官话）', value: '冀鲁官话' }],
  '上海市': [{ label: '上海话（吴语）', value: '吴语' }],
  '重庆市': [{ label: '重庆话（西南官话）', value: '西南官话' }],
  '河北省/石家庄市': [{ label: '石家庄话（冀鲁官话）', value: '冀鲁官话' }],
  '山东省/济南市': [{ label: '济南话（冀鲁官话）', value: '冀鲁官话' }],
  '山东省/青岛市': [{ label: '青岛话（胶辽官话）', value: '胶辽官话' }],
  '河南省/郑州市': [{ label: '郑州话（中原官话）', value: '中原官话' }],
  '陕西省/西安市': [{ label: '西安话（中原官话）', value: '中原官话' }],
  '山西省/太原市': [{ label: '太原话（晋语）', value: '晋语' }],
  '江苏省/南京市': [{ label: '南京话（江淮官话）', value: '江淮官话' }],
  '江苏省/苏州市': [{ label: '苏州话（吴语）', value: '吴语' }],
  '江苏省/徐州市': [{ label: '徐州话（中原官话）', value: '中原官话' }],
  '安徽省/合肥市': [{ label: '合肥话（江淮官话）', value: '江淮官话' }],
  '安徽省/黄山市': [{ label: '黄山话（徽语）', value: '徽语' }],
  '浙江省/杭州市': [{ label: '杭州话（吴语）', value: '吴语' }],
  '浙江省/宁波市': [{ label: '宁波话（吴语）', value: '吴语' }],
  '浙江省/温州市': [{ label: '温州话（吴语）', value: '吴语' }],
  '湖北省/武汉市': [{ label: '武汉话（西南官话）', value: '西南官话' }],
  '湖北省/宜昌市': [
    { label: '宜昌话（西南官话）', value: '西南官话' },
    { label: '宜都话（西南官话）', value: '西南官话' },
    { label: '兴山话（西南官话）', value: '西南官话' },
    { label: '五峰话（西南官话）', value: '西南官话' }
  ],
  '湖北省/十堰市': [{ label: '十堰话（西南官话）', value: '西南官话' }],
  '湖北省/恩施土家族苗族自治州': [
    { label: '恩施话（西南官话）', value: '西南官话' },
    { label: '巴东话（西南官话）', value: '西南官话' }
  ],
  '湖南省/长沙市': [{ label: '长沙话（湘语）', value: '湘语' }],
  '湖南省/衡阳市': [{ label: '衡阳话（湘语）', value: '湘语' }],
  '江西省/南昌市': [{ label: '南昌话（赣语）', value: '赣语' }],
  '福建省/福州市': [{ label: '福州话（闽东语）', value: '闽东语' }],
  '福建省/厦门市': [{ label: '厦门话（闽南语）', value: '闽南语' }],
  '福建省/泉州市': [{ label: '泉州话（闽南语）', value: '闽南语' }],
  '福建省/漳州市': [{ label: '漳州话（闽南语）', value: '闽南语' }],
  '福建省/莆田市': [{ label: '莆田话（莆仙语）', value: '莆仙语' }],
  '广东省/广州市': [{ label: '广州话（粤语）', value: '粤语' }],
  '广东省/深圳市': [{ label: '深圳话（粤语）', value: '粤语' }],
  '广东省/梅州市': [{ label: '梅州话（客家话）', value: '客家话' }],
  '广东省/潮州市': [{ label: '潮州话（闽南语）', value: '闽南语' }],
  '广西壮族自治区/南宁市': [{ label: '南宁平话（平话）', value: '平话' }],
  '广西壮族自治区/桂林市': [{ label: '桂林话（西南官话）', value: '西南官话' }],
  '四川省/成都市': [{ label: '成都话（西南官话）', value: '西南官话' }],
  '贵州省/贵阳市': [{ label: '贵阳话（西南官话）', value: '西南官话' }],
  '云南省/昆明市': [{ label: '昆明话（西南官话）', value: '西南官话' }],
  '甘肃省/兰州市': [{ label: '兰州话（兰银官话）', value: '兰银官话' }],
  '新疆维吾尔自治区/乌鲁木齐市': [{ label: '乌鲁木齐话（兰银官话）', value: '兰银官话' }],
  '海南省/海口市': [{ label: '海南话（闽语）', value: '闽南语' }],
  '台湾省/台北市': [{ label: '台北话（闽南语）', value: '闽南语' }]
}

function optionsForRegion(province, city) {
  const local = REGION_DIALECTS[`${province}/${city}`] || []
  const options = [...local, ...MAJOR_DIALECTS]
  const seen = new Set()
  return options.filter(option => {
    if (seen.has(option.label)) return false
    seen.add(option.label)
    return true
  })
}

module.exports = { MAJOR_DIALECTS, REGION_DIALECTS, optionsForRegion }

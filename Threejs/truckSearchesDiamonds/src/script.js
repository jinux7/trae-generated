import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import GUI from 'lil-gui'
import { createTruck } from './truck.js'

/**
 * Base
 */
// const gui = new GUI()
const canvas = document.querySelector('canvas.webgl')
const scene = new THREE.Scene()
scene.background = new THREE.Color('#C8C8C8')
scene.fog = new THREE.Fog('#C8C8C8', 8, 30)

/**
 * Lights
 */
// 环境光 - 基础照明
const ambientLight = new THREE.AmbientLight('#ffffff', 0.4)
scene.add(ambientLight)

// 半球光 - 模拟天空/地面
const hemisphereLight = new THREE.HemisphereLight('#C8C8C8', '#8B7355', 0.6)
scene.add(hemisphereLight)

// 方向光 - 产生阴影
const directionalLight = new THREE.DirectionalLight('#ffffff', 2.5)
directionalLight.position.set(10, 15, 5)
directionalLight.castShadow = true
directionalLight.shadow.mapSize.width = 1024
directionalLight.shadow.mapSize.height = 1024
directionalLight.shadow.camera.near = 0.5
directionalLight.shadow.camera.far = 50
directionalLight.shadow.camera.left = -15
directionalLight.shadow.camera.right = 15
directionalLight.shadow.camera.top = 15
directionalLight.shadow.camera.bottom = -15
directionalLight.shadow.bias = -0.0001
scene.add(directionalLight)

/**
 * Ground
 */
const groundGeometry = new THREE.PlaneGeometry(120, 120)
const groundMaterial = new THREE.MeshStandardMaterial({
    color: '#C8C8C8',
    roughness: 0.8,
    metalness: 0.1
})
const ground = new THREE.Mesh(groundGeometry, groundMaterial)
ground.rotation.x = -Math.PI / 2
ground.receiveShadow = true
ground.name = 'ground'
scene.add(ground)

// 地面网格线
const gridHelper = new THREE.GridHelper(120, 120, '#999999', '#cccccc')
gridHelper.position.y = 0.001
scene.add(gridHelper)

/**
 * 地面上的方盒子
 */
const obstacles = []
const boxCount = 120
const boxColors = ['#e76f51', '#f4a261', '#e9c46a', '#2a9d8f', '#264653', '#8ab17d', '#b5838d', '#6d6875']
for (let i = 0; i < boxCount; i++) {
    const size = 0.6 + Math.random() * 1.2
    const boxGeo = new THREE.BoxGeometry(
        size * (0.8 + Math.random() * 1.2),
        size * (0.5 + Math.random() * 1.0),
        size * (0.8 + Math.random() * 1.2)
    )
    const boxMat = new THREE.MeshStandardMaterial({
        color: boxColors[Math.floor(Math.random() * boxColors.length)],
        roughness: 0.5,
        metalness: 0.2
    })
    const box = new THREE.Mesh(boxGeo, boxMat)
    // 随机位置分布在整个 120x120 地面，避开中心区域(小车初始位置)
    let x, z
    do {
        x = (Math.random() - 0.5) * 110
        z = (Math.random() - 0.5) * 110
    } while (Math.abs(x) < 4 && Math.abs(z) < 4)
    box.position.set(x, boxGeo.parameters.height / 2, z)
    box.rotation.y = Math.random() * Math.PI
    box.castShadow = true
    box.receiveShadow = true
    scene.add(box)

    // 记录障碍物信息用于碰撞检测
    obstacles.push({
        mesh: box,
        radius: Math.sqrt(
            boxGeo.parameters.width * boxGeo.parameters.width +
            boxGeo.parameters.depth * boxGeo.parameters.depth
        ) / 2
    })
}

/**
 * 发光钻石（目标收集物）
 */
const diamondGeo = new THREE.OctahedronGeometry(0.7, 0)
diamondGeo.scale(1, 1.6, 1) // 拉长成钻石形状
const diamondMat = new THREE.MeshStandardMaterial({
    color: '#e8f0ff',
    roughness: 0.02,
    metalness: 0.05,
    emissive: '#aaccff',
    emissiveIntensity: 0.8
})
let glowingSphere = new THREE.Mesh(diamondGeo, diamondMat)
// 随机位置，避开卡车初始位置
let sx, sz
do {
    sx = (Math.random() - 0.5) * 100
    sz = (Math.random() - 0.5) * 100
} while (Math.abs(sx) < 8 && Math.abs(sz) < 8)
glowingSphere.position.set(sx, 1.1, sz)
glowingSphere.castShadow = true
glowingSphere.name = 'glowingSphere'
scene.add(glowingSphere)

// 钻石发光点光源
const sphereLight = new THREE.PointLight('#ccddff', 2.5, 6)
sphereLight.position.set(sx, 1.5, sz)
scene.add(sphereLight)

/**
 * Truck
 */
const car = createTruck({ bodyColor: '#c41e3a', trailerColor: '#d62828' })

// 容器组：负责移动和朝向旋转，car 的视觉偏移不受影响
const carContainer = new THREE.Group()
carContainer.add(car)
scene.add(carContainer)

/**
 * 目标点标记 (半透明圆环)
 */
const markerGeometry = new THREE.RingGeometry(0.15, 0.25, 32)
markerGeometry.rotateX(-Math.PI / 2)
const markerMaterial = new THREE.MeshBasicMaterial({
    color: '#ffff00',
    side: THREE.DoubleSide,
    opacity: 0.8,
    transparent: true
})
const marker = new THREE.Mesh(markerGeometry, markerMaterial)
marker.visible = false
marker.renderOrder = 1
marker.material.depthTest = false
marker.frustumCulled = false
scene.add(marker)

// 目标点脉冲内圈
const markerInnerGeo = new THREE.RingGeometry(0.05, 0.12, 32)
markerInnerGeo.rotateX(-Math.PI / 2)
const markerInner = new THREE.Mesh(markerInnerGeo, markerMaterial.clone())
markerInner.material.color.set('#ff8800')
markerInner.visible = false
markerInner.renderOrder = 1
markerInner.material.depthTest = false
markerInner.frustumCulled = false
scene.add(markerInner)

/**
 * Sizes
 */
const sizes = {
    width: window.innerWidth,
    height: window.innerHeight
}

window.addEventListener('resize', () => {
    sizes.width = window.innerWidth
    sizes.height = window.innerHeight
    camera.aspect = sizes.width / sizes.height
    camera.updateProjectionMatrix()
    renderer.setSize(sizes.width, sizes.height)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
})

/**
 * Camera
 */
const camera = new THREE.PerspectiveCamera(50, sizes.width / sizes.height, 0.1, 100)
camera.position.set(10, 7, 10)
camera.lookAt(0, 0, 0)

// 轨道控制器
const controls = new OrbitControls(camera, canvas)
controls.enableDamping = true
controls.dampingFactor = 0.08
controls.target.set(0, 0.8, 0)
controls.maxPolarAngle = Math.PI / 2.2
controls.enableZoom = false
controls.update()
scene.add(camera)

/**
 * Renderer
 */
const renderer = new THREE.WebGLRenderer({ canvas })
renderer.setSize(sizes.width, sizes.height)
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
renderer.shadowMap.enabled = true
renderer.shadowMap.type = THREE.PCFSoftShadowMap

/**
 * Minimap - 左上角小地图
 */
const minimapCanvas = document.getElementById('minimap')
const minimapRenderer = new THREE.WebGLRenderer({ canvas: minimapCanvas, alpha: true, antialias: true })
minimapRenderer.setSize(200, 200)
minimapRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
minimapRenderer.setClearColor(0x000000, 0)

// 正交相机俯视整个场景
const minimapCamera = new THREE.OrthographicCamera(-60, 60, 60, -60, 0.1, 200)
minimapCamera.position.set(0, 80, 0)
minimapCamera.lookAt(0, 0, 0)

// 小地图场景（独立场景，避免主场景光照/阴影干扰）
const minimapScene = new THREE.Scene()

// 地面背景
const minimapGroundGeo = new THREE.PlaneGeometry(120, 120)
const minimapGroundMat = new THREE.MeshBasicMaterial({ color: '#C8C8C8' })
const minimapGround = new THREE.Mesh(minimapGroundGeo, minimapGroundMat)
minimapGround.rotation.x = -Math.PI / 2
minimapScene.add(minimapGround)

// 障碍物简化为小方块
obstacles.forEach(obs => {
    const dotGeo = new THREE.CircleGeometry(0.5, 6)
    dotGeo.rotateX(-Math.PI / 2)
    const dotMat = new THREE.MeshBasicMaterial({ color: '#888888' })
    const dot = new THREE.Mesh(dotGeo, dotMat)
    dot.position.set(obs.mesh.position.x, 0.01, obs.mesh.position.z)
    minimapScene.add(dot)
})

// 卡车标记：红色三角箭头
const truckMarkerGeo = new THREE.ConeGeometry(2.0, 4.0, 3)
truckMarkerGeo.rotateX(Math.PI / 2)
truckMarkerGeo.rotateZ(-Math.PI / 2)
const truckMarkerMat = new THREE.MeshBasicMaterial({ color: '#ff3333' })
const truckMarker = new THREE.Mesh(truckMarkerGeo, truckMarkerMat)
truckMarker.position.set(0, 0.5, 0)
minimapScene.add(truckMarker)

// 目标点标记：蓝色圆点
const targetMarkerGeo = new THREE.CircleGeometry(1.8, 16)
targetMarkerGeo.rotateX(-Math.PI / 2)
const targetMarkerMat = new THREE.MeshBasicMaterial({ color: '#3388ff', transparent: true, opacity: 0.8 })
const targetMarker = new THREE.Mesh(targetMarkerGeo, targetMarkerMat)
targetMarker.visible = false
minimapScene.add(targetMarker)

// 钻石小地图标记（菱形 + 脉冲）
const minimapDiamondShape = new THREE.Shape()
const dSize = 1.5
minimapDiamondShape.moveTo(0, dSize)
minimapDiamondShape.lineTo(dSize, 0)
minimapDiamondShape.lineTo(0, -dSize)
minimapDiamondShape.lineTo(-dSize, 0)
minimapDiamondShape.closePath()
const minimapSphereDotGeo = new THREE.ShapeGeometry(minimapDiamondShape)
minimapSphereDotGeo.rotateX(-Math.PI / 2)
const minimapSphereDotMat = new THREE.MeshBasicMaterial({
    color: '#88bbff',
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.9
})
const minimapSphereDot = new THREE.Mesh(minimapSphereDotGeo, minimapSphereDotMat)
minimapSphereDot.position.set(sx, 0.03, sz)
minimapScene.add(minimapSphereDot)

/**
 * 点击移动逻辑
 */
const raycaster = new THREE.Raycaster()
const mouse = new THREE.Vector2()
const targetPosition = new THREE.Vector3()
const moveSpeed = 1.8
let isMoving = false

// 区分拖拽（轨道控制）和点击（移动小车）
let mouseDownPos = new THREE.Vector2()

canvas.addEventListener('pointerdown', (event) => {
    mouseDownPos.set(event.clientX, event.clientY)
})

canvas.addEventListener('pointerup', (event) => {
    if (gamePaused) return

    const dx = event.clientX - mouseDownPos.x
    const dy = event.clientY - mouseDownPos.y
    // 移动距离小于 3px 视为点击，否则是轨道控制拖拽
    if (Math.sqrt(dx * dx + dy * dy) > 3) return

    // 计算鼠标在归一化设备坐标中的位置
    mouse.x = (event.clientX / sizes.width) * 2 - 1
    mouse.y = -(event.clientY / sizes.height) * 2 + 1

    raycaster.setFromCamera(mouse, camera)

    // 检测与地面的交点
    const intersects = raycaster.intersectObject(ground)
    if (intersects.length > 0) {
        const point = intersects[0].point
        targetPosition.set(point.x, 0, point.z)
        isMoving = true
        stuckTimer = 0
        lastClosestDistance = Infinity

        // 显示目标点标记
        marker.position.copy(targetPosition).setY(0.02)
        marker.visible = true
        markerInner.position.copy(targetPosition).setY(0.03)
        markerInner.visible = true

        // 小地图目标点
        targetMarker.position.copy(targetPosition).setY(0.5)
        targetMarker.visible = true
    }
})

/**
 * 计时器 DOM
 */
const timerEl = document.createElement('div')
timerEl.id = 'timer'
timerEl.textContent = '00:00:000'
document.body.appendChild(timerEl)

/**
 * 爆炸粒子效果
 */
const explosionParticles = []

function triggerExplosion(position) {
    const particleCount = 60
    for (let i = 0; i < particleCount; i++) {
        const pGeo = new THREE.SphereGeometry(0.06 + Math.random() * 0.1, 6, 6)
        const hue = 0.55 + Math.random() * 0.15 // 蓝白色调
        const pMat = new THREE.MeshBasicMaterial({
            color: new THREE.Color().setHSL(hue, 1, 0.5 + Math.random() * 0.5),
            transparent: true,
            opacity: 1
        })
        const particle = new THREE.Mesh(pGeo, pMat)
        particle.position.copy(position)
        const angle = Math.random() * Math.PI * 2
        const phi = Math.random() * Math.PI * 0.5
        const speed = 2 + Math.random() * 5
        particle.userData = {
            velocity: new THREE.Vector3(
                Math.cos(phi) * Math.cos(angle) * speed,
                Math.sin(phi) * speed + 1,
                Math.cos(phi) * Math.sin(angle) * speed
            ),
            life: 0.6 + Math.random() * 0.8,
            age: 0
        }
        scene.add(particle)
        explosionParticles.push(particle)
    }
}

/**
 * 游戏状态
 */
let gamePaused = false
let elapsedGameTime = 0

/**
 * Animate
 */
const clock = new THREE.Clock()
const carRadius = 1.4 // 半挂卡车碰撞半径
let stuckTimer = 0 // 卡住计时器
let lastClosestDistance = Infinity // 记录最近一次最接近目标的距离

// 碰撞检测：检查小车在指定位置是否与障碍物重叠
function checkCollision(x, z) {
    for (const obs of obstacles) {
        const dx = x - obs.mesh.position.x
        const dz = z - obs.mesh.position.z
        const dist = Math.sqrt(dx * dx + dz * dz)
        if (dist < carRadius + obs.radius) {
            return true
        }
    }
    return false
}

// 障碍物避让：尝试找到不碰撞的移动方向
function getAvoidanceDirection(fromX, fromZ, desiredDir) {
    // 直接方向不碰撞就直接用
    const step = 0.3
    const testX = fromX + desiredDir.x * step
    const testZ = fromZ + desiredDir.z * step
    if (!checkCollision(testX, testZ)) {
        return desiredDir.clone()
    }

    // 尝试左右偏转，找最近的可行方向
    const angles = [0.4, -0.4, 0.8, -0.8, 1.2, -1.2, 1.6, -1.6]
    for (const angle of angles) {
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        const newDir = new THREE.Vector3(
            desiredDir.x * cos - desiredDir.z * sin,
            0,
            desiredDir.x * sin + desiredDir.z * cos
        ).normalize()
        const tx = fromX + newDir.x * step
        const tz = fromZ + newDir.z * step
        if (!checkCollision(tx, tz)) {
            return newDir
        }
    }

    // 所有方向都碰撞，原地停止
    return new THREE.Vector3(0, 0, 0)
}

const tick = () => {
    const deltaTime = Math.min(clock.getDelta(), 0.1)

    // 更新轨道控制器
    controls.update()

    // 小车移动
    if (isMoving && !gamePaused) {
        const currentPos = carContainer.position.clone()
        const direction = new THREE.Vector3().subVectors(targetPosition, currentPos)
        direction.y = 0
        const distance = direction.length()

        if (distance < 0.05) {
            // 到达目标
            carContainer.position.copy(targetPosition)
            isMoving = false
            marker.visible = false
            markerInner.visible = false
            targetMarker.visible = false
            stuckTimer = 0
            lastClosestDistance = Infinity
        } else {
            direction.normalize()

            // 障碍物避让
            const moveDir = getAvoidanceDirection(currentPos.x, currentPos.z, direction)

            // 被障碍物完全挡住，无法继续靠近目标，停在当前位置
            if (moveDir.length() < 0.001) {
                isMoving = false
                marker.visible = false
                markerInner.visible = false
                targetMarker.visible = false
                stuckTimer = 0
                lastClosestDistance = Infinity
            } else {
                // 检测是否在靠近目标
                if (distance < lastClosestDistance - 0.01) {
                    // 在靠近，重置卡住计时器
                    lastClosestDistance = distance
                    stuckTimer = 0
                } else {
                    // 没有靠近，累加卡住计时
                    stuckTimer += deltaTime
                }

                // 超过 0.8 秒无法靠近目标，停在当前位置
                if (stuckTimer > 0.8) {
                    isMoving = false
                    marker.visible = false
                    markerInner.visible = false
                    targetMarker.visible = false
                    stuckTimer = 0
                    lastClosestDistance = Infinity
                } else {
                    const step = moveSpeed * deltaTime
                    if (step >= distance) {
                        carContainer.position.copy(targetPosition)
                        isMoving = false
                        marker.visible = false
                        markerInner.visible = false
                        targetMarker.visible = false
                        stuckTimer = 0
                        lastClosestDistance = Infinity
                    } else {
                        carContainer.position.add(moveDir.clone().multiplyScalar(step))

                        // 旋转小车朝向实际移动方向
                        const targetAngle = Math.atan2(moveDir.x, moveDir.z)
                        const currentAngle = carContainer.rotation.y
                        let angleDiff = targetAngle - currentAngle
                        while (angleDiff > Math.PI) angleDiff -= Math.PI * 2
                        while (angleDiff < -Math.PI) angleDiff += Math.PI * 2
                        carContainer.rotation.y += angleDiff * Math.min(deltaTime * 8, 1)

                        // 相机跟随卡车：保持固定俯视角度，不随车头转向变化
                        const targetCamPos = new THREE.Vector3(
                            carContainer.position.x + 8,
                            carContainer.position.y + 6,
                            carContainer.position.z + 8
                        )
                        camera.position.lerp(targetCamPos, 0.05)
                        controls.target.lerp(carContainer.position, 0.08)
                    }
                }
            }
        }
    }

    // 计时器更新
    if (!gamePaused) {
        elapsedGameTime += deltaTime
        const totalMs = Math.floor(elapsedGameTime * 1000)
        const minutes = Math.floor(totalMs / 60000)
        const seconds = Math.floor((totalMs % 60000) / 1000)
        const ms = totalMs % 1000
        timerEl.textContent =
            `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}:${String(ms).padStart(3, '0')}`
    }

    // 钻石旋转动画
    if (glowingSphere) {
        glowingSphere.rotation.y += deltaTime * 1.2
    }

    // 碰撞检测：卡车 vs 发光钻石
    if (!gamePaused && glowingSphere) {
        const dx = carContainer.position.x - glowingSphere.position.x
        const dz = carContainer.position.z - glowingSphere.position.z
        const dist = Math.sqrt(dx * dx + dz * dz)
        if (dist < carRadius + 0.8) {
            // 碰撞！触发爆炸，暂停游戏
            gamePaused = true
            isMoving = false
            marker.visible = false
            markerInner.visible = false
            targetMarker.visible = false
            triggerExplosion(glowingSphere.position.clone())
            scene.remove(glowingSphere)
            scene.remove(sphereLight)
            minimapScene.remove(minimapSphereDot)
            glowingSphere = null
        }
    }

    // 更新爆炸粒子
    for (let i = explosionParticles.length - 1; i >= 0; i--) {
        const p = explosionParticles[i]
        p.userData.age += deltaTime
        if (p.userData.age >= p.userData.life) {
            scene.remove(p)
            p.geometry.dispose()
            p.material.dispose()
            explosionParticles.splice(i, 1)
        } else {
            const progress = p.userData.age / p.userData.life
            p.position.x += p.userData.velocity.x * deltaTime
            p.position.y += p.userData.velocity.y * deltaTime
            p.position.z += p.userData.velocity.z * deltaTime
            p.userData.velocity.y -= 9.8 * deltaTime // 重力
            p.material.opacity = 1 - progress
            p.scale.setScalar(1 - progress * 0.6)
        }
    }

    // 目标点标记脉冲动画
    if (marker.visible) {
        const elapsedTime = clock.elapsedTime
        const scale = 1 + Math.sin(elapsedTime * 6) * 0.2
        marker.scale.setScalar(scale)
        marker.material.opacity = 0.3 + Math.sin(elapsedTime * 6) * 0.3
        markerInner.scale.setScalar(1 + Math.sin(elapsedTime * 8 + Math.PI) * 0.15)
    }

    // Render
    renderer.render(scene, camera)

    // 同步小地图标记并渲染
    truckMarker.position.set(carContainer.position.x, 0.5, carContainer.position.z)
    truckMarker.rotation.y = carContainer.rotation.y

    // 钻石标记脉冲动画
    if (glowingSphere) {
        const pulse = 1 + Math.sin(clock.elapsedTime * 4) * 0.25
        minimapSphereDot.scale.setScalar(pulse)
        minimapSphereDotMat.opacity = 0.6 + Math.sin(clock.elapsedTime * 4) * 0.3
    }

    minimapRenderer.render(minimapScene, minimapCamera)

    window.requestAnimationFrame(tick)
}

tick()
import * as THREE from 'three'

/**
 * 创建半挂卡车
 * @param {Object} options
 * @param {number} options.bodyColor 车身颜色
 * @param {number} options.trailerColor 货箱颜色
 * @returns {THREE.Group} 卡车模型组
 */
export function createTruck({ bodyColor = '#c41e3a', trailerColor = '#d62828' } = {}) {
    const car = new THREE.Group()

    // --- 材质定义 ---
    const bodyMaterial = new THREE.MeshStandardMaterial({
        color: bodyColor,
        roughness: 0.2,
        metalness: 0.7
    })
    const trailerMaterial = new THREE.MeshStandardMaterial({
        color: trailerColor,
        roughness: 0.3,
        metalness: 0.5
    })
    const cabinMaterial = new THREE.MeshStandardMaterial({
        color: '#1d3557',
        roughness: 0.15,
        metalness: 0.4,
        opacity: 0.85,
        transparent: true
    })
    const wheelMaterial = new THREE.MeshStandardMaterial({
        color: '#1a1a1a',
        roughness: 0.85,
        metalness: 0.1
    })
    const rimMaterial = new THREE.MeshStandardMaterial({
        color: '#e0e8f0',
        roughness: 0.1,
        metalness: 0.98,
        envMapIntensity: 1.2
    })
    const bumperMaterial = new THREE.MeshStandardMaterial({
        color: '#2a2a2a',
        roughness: 0.5,
        metalness: 0.5
    })
    const grilleMaterial = new THREE.MeshStandardMaterial({
        color: '#111111',
        roughness: 0.7,
        metalness: 0.3
    })
    const lightMaterial = new THREE.MeshStandardMaterial({
        color: '#fffacd',
        roughness: 0.15,
        metalness: 0.1,
        emissive: '#fffacd',
        emissiveIntensity: 0.6
    })
    const tailLightMaterial = new THREE.MeshStandardMaterial({
        color: '#cc0000',
        roughness: 0.15,
        metalness: 0.1,
        emissive: '#cc0000',
        emissiveIntensity: 0.7
    })
    const chromeMaterial = new THREE.MeshStandardMaterial({
        color: '#e8e8e8',
        roughness: 0.1,
        metalness: 0.95
    })

    // --- 尺寸参数 ---
    const truckW = 1.0
    const wheelRadius = 0.26
    const wheelWidth = 0.22
    const wheelY = wheelRadius

    // ========== 车头部分 (Cab) ==========
    const cabL = 1.6
    const cabH = 1.25

    // --- 车头底盘（稍微突出一点点） ---
    const cabChassisGeo = new THREE.BoxGeometry(cabL * 0.88, 0.18, truckW * 0.92)
    const cabChassis = new THREE.Mesh(cabChassisGeo, bodyMaterial)
    cabChassis.position.set(cabL * 0.385, wheelY + 0.09, 0)
    cabChassis.castShadow = true
    car.add(cabChassis)

    // --- 车头主体：前部上下平整的垂直面 ---
    const cabBodyGeo = new THREE.BoxGeometry(cabL * 0.65, 1.1, truckW * 0.88)
    const cabBody = new THREE.Mesh(cabBodyGeo, bodyMaterial)
    cabBody.position.set(cabL * 0.38, wheelY + 0.55 + 0.08, 0)
    cabBody.castShadow = true
    car.add(cabBody)

    // --- 前格栅（占满平整前脸） ---
    const grilleGeo = new THREE.BoxGeometry(0.04, 0.75, truckW * 0.72)
    const grille = new THREE.Mesh(grilleGeo, grilleMaterial)
    grille.position.set(cabL * 0.71, wheelY + 0.48 + 0.08, 0)
    car.add(grille)

    for (let i = 0; i < 6; i++) {
        const barGeo = new THREE.BoxGeometry(0.045, 0.02, truckW * 0.68)
        const bar = new THREE.Mesh(barGeo, chromeMaterial)
        bar.position.set(cabL * 0.72, wheelY + 0.18 + i * 0.11 + 0.08, 0)
        car.add(bar)
    }

    // --- 前保险杠微突出 ---
    const frontBumperGeo = new THREE.BoxGeometry(0.008, 0.16, truckW * 0.98)
    const frontBumper = new THREE.Mesh(frontBumperGeo, bumperMaterial)
    frontBumper.position.set(cabL * 0.692, wheelY + 0.08, 0)
    frontBumper.castShadow = true
    car.add(frontBumper)

    const bumperTrimGeo = new THREE.BoxGeometry(0.012, 0.025, truckW * 0.99)
    const bumperTrim = new THREE.Mesh(bumperTrimGeo, chromeMaterial)
    bumperTrim.position.set(cabL * 0.696, wheelY + 0.005, 0)
    car.add(bumperTrim)

    // --- 大灯（扁平，位于前脸上下） ---
    const headlightGeo = new THREE.BoxGeometry(0.03, 0.12, 0.22)
    const headlightL = new THREE.Mesh(headlightGeo, lightMaterial)
    headlightL.position.set(cabL * 0.72, wheelY + 0.78, truckW * 0.36)
    car.add(headlightL)
    const headlightR = new THREE.Mesh(headlightGeo, lightMaterial)
    headlightR.position.set(cabL * 0.72, wheelY + 0.78, -truckW * 0.36)
    car.add(headlightR)

    // --- 挡风玻璃（更小，嵌入车头） ---
    const windshieldGeo = new THREE.BoxGeometry(0.025, 0.32, truckW * 0.62)
    const windshieldMat = new THREE.MeshStandardMaterial({
        color: '#a8dadc',
        roughness: 0.05,
        metalness: 0.15,
        opacity: 0.6,
        transparent: true,
        side: THREE.DoubleSide
    })
    const windshield = new THREE.Mesh(windshieldGeo, windshieldMat)
    windshield.position.set(cabL * 0.71, wheelY + 1.02, 0)
    windshield.castShadow = true
    car.add(windshield)

    // --- 侧窗（玻璃质感，嵌入车门） ---
    const sideWindowGeo = new THREE.BoxGeometry(cabL * 0.28, 0.34, 0.02)
    const sideWindowMat = new THREE.MeshStandardMaterial({
        color: '#a8dadc',
        roughness: 0.05,
        metalness: 0.15,
        opacity: 0.55,
        transparent: true,
        side: THREE.DoubleSide
    })
    const windowL = new THREE.Mesh(sideWindowGeo, sideWindowMat)
    windowL.position.set(cabL * 0.4, wheelY + 1.04, truckW * 0.435)
    car.add(windowL)
    const windowR = new THREE.Mesh(sideWindowGeo, sideWindowMat)
    windowR.position.set(cabL * 0.4, wheelY + 1.04, -truckW * 0.435)
    car.add(windowR)

    // --- 后视镜 ---
    function createMirror(side) {
        const s = side > 0 ? 1 : -1
        const mg = new THREE.Group()
        const armGeo = new THREE.CylinderGeometry(0.018, 0.018, 0.25, 8)
        const arm = new THREE.Mesh(armGeo, chromeMaterial)
        arm.rotation.z = Math.PI / 2 * s
        arm.position.set(s * 0.125, 0, 0)
        mg.add(arm)
        const headGeo = new THREE.BoxGeometry(0.06, 0.14, 0.04)
        const headMat = new THREE.MeshStandardMaterial({ color: '#222', roughness: 0.3, metalness: 0.5 })
        const head = new THREE.Mesh(headGeo, headMat)
        head.position.set(s * 0.24, 0.04, 0)
        mg.add(head)
        return mg
    }
    const mirrorL = createMirror(1)
    mirrorL.position.set(cabL * 0.12, wheelY + 1.13, truckW * 0.48)
    car.add(mirrorL)
    const mirrorR = createMirror(-1)
    mirrorR.position.set(cabL * 0.12, wheelY + 1.13, -truckW * 0.48)
    car.add(mirrorR)

    // --- 车顶导流罩 ---
    const spoilerGeo = new THREE.BoxGeometry(cabL * 0.35, 0.18, truckW * 0.7)
    const spoiler = new THREE.Mesh(spoilerGeo, bodyMaterial)
    spoiler.position.set(-cabL * 0.08, wheelY + 1.24, 0)
    spoiler.rotation.z = 0.15
    spoiler.castShadow = true
    car.add(spoiler)

    // --- 车顶灯排 ---
    const roofLightBarMat = new THREE.MeshStandardMaterial({ color: '#ffffff', emissive: '#ffffff', emissiveIntensity: 0.4 })
    const roofLightBarGeo = new THREE.BoxGeometry(0.32, 0.05, 0.08)
    const roofLightBar = new THREE.Mesh(roofLightBarGeo, roofLightBarMat)
    roofLightBar.position.set(cabL * 0.05, wheelY + 1.37, 0)
    car.add(roofLightBar)
    for (let i = 0; i < 4; i++) {
        const rlGeo = new THREE.BoxGeometry(0.05, 0.035, 0.045)
        const rl = new THREE.Mesh(rlGeo, lightMaterial)
        rl.position.set(cabL * 0.02 + i * 0.1, wheelY + 1.38, 0)
        car.add(rl)
    }

    // --- 排气管 ---
    const exhaustGeo = new THREE.CylinderGeometry(0.05, 0.055, 0.7, 12)
    const exhaustL = new THREE.Mesh(exhaustGeo, chromeMaterial)
    exhaustL.position.set(-cabL * 0.15, wheelY + 1.03, truckW * 0.38)
    car.add(exhaustL)
    const exhaustR = new THREE.Mesh(exhaustGeo, chromeMaterial)
    exhaustR.position.set(-cabL * 0.15, wheelY + 1.03, -truckW * 0.38)
    car.add(exhaustR)
    const capGeo = new THREE.CylinderGeometry(0.058, 0.05, 0.06, 12)
    const capL = new THREE.Mesh(capGeo, chromeMaterial)
    capL.position.set(-cabL * 0.15, wheelY + 1.40, truckW * 0.38)
    car.add(capL)
    const capR = new THREE.Mesh(capGeo, chromeMaterial)
    capR.position.set(-cabL * 0.15, wheelY + 1.40, -truckW * 0.38)
    car.add(capR)

    // ========== 货箱部分 (Trailer) ==========
    const trailerL = 5.0
    const trailerH = 1.6
    const trailerStartX = -cabL * 0.08

    // --- 货箱主体 ---
    const trailerGeo = new THREE.BoxGeometry(trailerL, trailerH, truckW * 0.94)
    const trailer = new THREE.Mesh(trailerGeo, trailerMaterial)
    trailer.position.set(trailerStartX - trailerL / 2, wheelY + trailerH / 2 + 0.08, 0)
    trailer.castShadow = true
    trailer.receiveShadow = true
    car.add(trailer)

    // --- 货箱前围 ---
    const trailerFrontGeo = new THREE.BoxGeometry(0.12, trailerH * 0.96, truckW * 0.88)
    const trailerFront = new THREE.Mesh(trailerFrontGeo, trailerMaterial)
    trailerFront.position.set(trailerStartX + 0.02, wheelY + trailerH * 0.48 + 0.08, 0)
    trailerFront.castShadow = true
    car.add(trailerFront)

    // --- 货箱底护板 ---
    const trailerSkirtGeo = new THREE.BoxGeometry(trailerL * 0.98, 0.12, truckW * 0.96)
    const trailerSkirt = new THREE.Mesh(trailerSkirtGeo, bumperMaterial)
    trailerSkirt.position.set(trailerStartX - trailerL / 2, wheelY + 0.06, 0)
    trailerSkirt.castShadow = true
    car.add(trailerSkirt)

    // --- 银色腰线 ---
    const trimLineGeo = new THREE.BoxGeometry(trailerL * 0.96, 0.025, 0.01)
    const trimLineL = new THREE.Mesh(trimLineGeo, chromeMaterial)
    trimLineL.position.set(trailerStartX - trailerL / 2, wheelY + trailerH * 0.58 + 0.08, truckW * 0.47)
    car.add(trimLineL)
    const trimLineR = new THREE.Mesh(trimLineGeo, chromeMaterial)
    trimLineR.position.set(trailerStartX - trailerL / 2, wheelY + trailerH * 0.58 + 0.08, -truckW * 0.47)
    car.add(trimLineR)

    // --- 尾部装饰条纹 ---
    for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 8; col++) {
            const stripeGeo = new THREE.BoxGeometry(0.015, 0.06, 0.01)
            const stripe = new THREE.Mesh(stripeGeo, chromeMaterial)
            stripe.position.set(
                trailerStartX - trailerL + 0.08 + col * 0.12,
                wheelY + 0.2 + row * 0.2 + 0.08,
                truckW * 0.47
            )
            car.add(stripe)
            const s2 = stripe.clone()
            s2.position.z = -truckW * 0.47
            car.add(s2)
        }
    }

    // --- 尾灯 ---
    const tTailGeo = new THREE.BoxGeometry(0.04, 0.18, 0.12)
    const ttailL = new THREE.Mesh(tTailGeo, tailLightMaterial)
    ttailL.position.set(trailerStartX - trailerL + 0.02, wheelY + trailerH * 0.55 + 0.08, truckW * 0.38)
    car.add(ttailL)
    const ttailR = new THREE.Mesh(tTailGeo, tailLightMaterial)
    ttailR.position.set(trailerStartX - trailerL + 0.02, wheelY + trailerH * 0.55 + 0.08, -truckW * 0.38)
    car.add(ttailR)

    // --- 尾部防撞梁 ---
    const rearBumperGeo = new THREE.BoxGeometry(0.06, 0.1, truckW * 0.98)
    const rearBumper = new THREE.Mesh(rearBumperGeo, bumperMaterial)
    rearBumper.position.set(trailerStartX - trailerL + 0.03, wheelY + 0.05, 0)
    rearBumper.castShadow = true
    car.add(rearBumper)

    // ========== 轮子 ==========
    function createWheel(x, z) {
        const wg = new THREE.Group()
        const tireGeo = new THREE.CylinderGeometry(wheelRadius, wheelRadius, wheelWidth, 28)
        const tire = new THREE.Mesh(tireGeo, wheelMaterial)
        tire.rotation.x = Math.PI / 2
        tire.castShadow = true
        wg.add(tire)
        const rimGeo = new THREE.CylinderGeometry(wheelRadius * 0.56, wheelRadius * 0.56, wheelWidth * 1.02, 20)
        const rim = new THREE.Mesh(rimGeo, rimMaterial)
        rim.rotation.x = Math.PI / 2
        wg.add(rim)
        for (let i = 0; i < 6; i++) {
            const spokeGeo = new THREE.BoxGeometry(wheelWidth * 1.03, wheelRadius * 0.44, wheelRadius * 0.055)
            const spoke = new THREE.Mesh(spokeGeo, rimMaterial)
            spoke.rotation.y = (Math.PI / 3) * i
            spoke.position.y = wheelRadius * 0.27
            wg.add(spoke)
        }
        const hubCapGeo = new THREE.CylinderGeometry(wheelRadius * 0.2, wheelRadius * 0.2, wheelWidth * 1.04, 16)
        const hubCap = new THREE.Mesh(hubCapGeo, chromeMaterial)
        hubCap.rotation.x = Math.PI / 2
        wg.add(hubCap)
        wg.position.set(x, wheelY, z)
        return wg
    }

    function createDualWheelAxle(axleX) {
        const dualGap = wheelWidth * 1.15
        const outerZ = truckW * 0.5 + wheelWidth * 0.35 + dualGap * 0.5
        const innerZ = truckW * 0.5 + wheelWidth * 0.35 - dualGap * 0.5

        car.add(createWheel(axleX, outerZ))
        car.add(createWheel(axleX, innerZ))
        car.add(createWheel(axleX, -outerZ))
        car.add(createWheel(axleX, -innerZ))
    }

    const fwZ = truckW * 0.5 + wheelWidth * 0.35

    // 前转向桥
    car.add(createWheel(cabL * 0.42, fwZ))
    car.add(createWheel(cabL * 0.42, -fwZ))

    // 后轮布局
    const driveAxle = -cabL * 0.45
    const trailerAxle1 = -cabL * 0.45 - 0.62
    const trailerAxle2 = -cabL * 0.45 - 2.9
    const trailerAxle2_5 = -cabL * 0.45 - 3.35
    const trailerAxle3 = -cabL * 0.45 - 3.8
    createDualWheelAxle(driveAxle)
    createDualWheelAxle(trailerAxle1)
    createDualWheelAxle(trailerAxle2)
    createDualWheelAxle(trailerAxle2_5)
    createDualWheelAxle(trailerAxle3)

    // --- 轮眉 ---
    const fenderGeo = new THREE.BoxGeometry(0.38, 0.06, wheelWidth * 2.6)
    const fenderMat = new THREE.MeshStandardMaterial({ color: '#333', roughness: 0.5, metalness: 0.4 })
    const fenderFL = new THREE.Mesh(fenderGeo, fenderMat)
    fenderFL.position.set(cabL * 0.42, wheelY + wheelRadius + 0.03, fwZ)
    car.add(fenderFL)
    const fenderFR = fenderFL.clone(); fenderFR.position.z = -fwZ; car.add(fenderFR)

    const dualFenderGeo = new THREE.BoxGeometry(0.38, 0.06, wheelWidth * 3.2)
    const fenderD = new THREE.Mesh(dualFenderGeo, fenderMat)
    fenderD.position.set(driveAxle, wheelY + wheelRadius + 0.03, 0)
    car.add(fenderD)

    const fenderT1 = new THREE.Mesh(dualFenderGeo, fenderMat)
    fenderT1.position.set(trailerAxle1, wheelY + wheelRadius + 0.03, 0)
    car.add(fenderT1)

    const fenderT2 = new THREE.Mesh(dualFenderGeo, fenderMat)
    fenderT2.position.set(trailerAxle2, wheelY + wheelRadius + 0.03, 0)
    car.add(fenderT2)

    const fenderT2_5 = new THREE.Mesh(dualFenderGeo, fenderMat)
    fenderT2_5.position.set(trailerAxle2_5, wheelY + wheelRadius + 0.03, 0)
    car.add(fenderT2_5)

    const fenderT3 = new THREE.Mesh(dualFenderGeo, fenderMat)
    fenderT3.position.set(trailerAxle3, wheelY + wheelRadius + 0.03, 0)
    car.add(fenderT3)

    // 旋转车身，让车身长轴 (原+X) 对齐 +Z 方向
    car.rotation.y = -Math.PI / 2

    return car
}

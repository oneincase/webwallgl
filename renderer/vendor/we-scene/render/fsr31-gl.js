import { linkProgram } from './gl-util.js'

const FULLSCREEN = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

export function createFsr31Gl(gl, registry) {
  const textures = new Set()
  const framebuffers = new Set()
  const programs = []
  const vao = gl.createVertexArray()
  if (!vao) throw new Error('无法创建超分顶点数组')
  registry?.vertexArray(vao)

  function program(fragment, vertex = FULLSCREEN) {
    const handle = linkProgram(gl, vertex, fragment, { attribs: [] })
    programs.push(handle)
    registry?.program(handle)
    const uniforms = []
    const count = gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS)
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(handle, i)
      if (!info) continue
      const location = gl.getUniformLocation(handle, info.name)
      if (location !== null) uniforms.push({ name: info.name, type: info.type, location })
    }
    return { handle, uniforms }
  }

  function texture(width, height, format, { linear = false, levels = 1 } = {}) {
    const tex = gl.createTexture()
    if (!tex) throw new Error('无法创建超分纹理')
    textures.add(tex)
    registry?.texture(tex)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texStorage2D(gl.TEXTURE_2D, levels, format, width, height)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, levels > 1 ? gl.LINEAR_MIPMAP_NEAREST : linear ? gl.LINEAR : gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, linear ? gl.LINEAR : gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, levels - 1)
    gl.bindTexture(gl.TEXTURE_2D, null)
    return tex
  }

  function framebuffer(colors, depth = null) {
    const fbo = gl.createFramebuffer()
    if (!fbo) throw new Error('无法创建超分帧缓冲')
    framebuffers.add(fbo)
    registry?.framebuffer(fbo)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    for (let i = 0; i < colors.length; i++) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, colors[i], 0)
    }
    if (depth) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0)
    gl.drawBuffers(colors.length ? colors.map((_, i) => gl.COLOR_ATTACHMENT0 + i) : [gl.NONE])
    gl.readBuffer(colors.length ? gl.COLOR_ATTACHMENT0 : gl.NONE)
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`超分帧缓冲不完整（${status.toString(16)}）`)
    return fbo
  }

  function use(pass, fbo, width, height, values) {
    gl.bindVertexArray(vao)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.viewport(0, 0, width, height)
    gl.useProgram(pass.handle)
    let unit = 0
    for (const { name, type, location } of pass.uniforms) {
      const value = values[name]
      if (value === undefined) throw new Error(`超分阶段缺少输入 ${name}`)
      switch (type) {
        case gl.SAMPLER_2D:
          gl.activeTexture(gl.TEXTURE0 + unit)
          gl.bindSampler(unit, null)
          gl.bindTexture(gl.TEXTURE_2D, value)
          gl.uniform1i(location, unit++)
          break
        case gl.INT:
        case gl.BOOL: gl.uniform1i(location, value); break
        case gl.UNSIGNED_INT: gl.uniform1ui(location, value); break
        case gl.INT_VEC2: gl.uniform2iv(location, value); break
        case gl.UNSIGNED_INT_VEC2: gl.uniform2uiv(location, value); break
        case gl.UNSIGNED_INT_VEC4: gl.uniform4uiv(location, value); break
        case gl.FLOAT: gl.uniform1f(location, value); break
        case gl.FLOAT_VEC2: gl.uniform2fv(location, value); break
        case gl.FLOAT_VEC3: gl.uniform3fv(location, value); break
        case gl.FLOAT_VEC4: gl.uniform4fv(location, value); break
        default: throw new Error(`超分阶段无法绑定 ${name}（${type}）`)
      }
    }
  }

  function draw(pass, fbo, width, height, values) {
    use(pass, fbo, width, height, values)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  function releaseTargets() {
    for (const fbo of framebuffers) {
      gl.deleteFramebuffer(fbo)
      registry?.release(fbo)
    }
    for (const tex of textures) {
      gl.deleteTexture(tex)
      registry?.release(tex)
    }
    framebuffers.clear()
    textures.clear()
  }

  function dispose() {
    releaseTargets()
    for (const handle of programs) {
      gl.deleteProgram(handle)
      registry?.release(handle)
    }
    programs.length = 0
    gl.deleteVertexArray(vao)
    registry?.release(vao)
  }

  return { program, texture, framebuffer, use, draw, releaseTargets, dispose }
}

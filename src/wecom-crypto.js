// 企业微信回调消息加解密（WXBizMsgCrypt 等价实现，纯 Node 内置 crypto）
// 参考：https://developer.work.weixin.qq.com/document/path/90968
import crypto from 'node:crypto';

export class WecomCrypto {
  /**
   * @param {string} token          后台「接收消息」里填的 Token
   * @param {string} encodingAesKey 43 位 EncodingAESKey
   * @param {string} receiveId      企业 CorpID（用于校验解密后的 receiveid）
   */
  constructor(token, encodingAesKey, receiveId) {
    this.token = token;
    this.receiveId = receiveId;
    // EncodingAESKey 是 32 字节 AES key 的 base64（去掉了尾部的 '='），补回来再解码
    this.aesKey = Buffer.from(encodingAesKey + '=', 'base64');
    if (this.aesKey.length !== 32) {
      throw new Error(`EncodingAESKey 解出来不是 32 字节，实际 ${this.aesKey.length}，检查是不是 43 位`);
    }
    this.iv = this.aesKey.subarray(0, 16);
  }

  // 按 token/timestamp/nonce/encrypt 字典序拼接后 SHA1
  sign(timestamp, nonce, encrypt) {
    const str = [this.token, String(timestamp), String(nonce), encrypt].sort().join('');
    return crypto.createHash('sha1').update(str).digest('hex');
  }

  verifySignature(signature, timestamp, nonce, encrypt) {
    const expected = this.sign(timestamp, nonce, encrypt);
    // 定长比较，避免时序侧信道
    if (expected.length !== String(signature).length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
  }

  /**
   * 解密 Encrypt 密文
   * 明文结构：16字节随机 | 4字节msg长度(大端) | msg | receiveid
   * @returns {{ msg: string, receiveId: string }}
   */
  decrypt(encrypt) {
    const decipher = crypto.createDecipheriv('aes-256-cbc', this.aesKey, this.iv);
    decipher.setAutoPadding(false);
    let buf = Buffer.concat([decipher.update(Buffer.from(encrypt, 'base64')), decipher.final()]);
    // 去 PKCS#7 填充
    const pad = buf[buf.length - 1];
    if (pad < 1 || pad > 32) throw new Error('解密填充异常，凭证或密文不对');
    buf = buf.subarray(0, buf.length - pad);

    const msgLen = buf.readUInt32BE(16);
    const msg = buf.subarray(20, 20 + msgLen).toString('utf8');
    const receiveId = buf.subarray(20 + msgLen).toString('utf8');
    return { msg, receiveId };
  }

  /**
   * URL 验证（GET）：校验签名 → 解密 echostr → 返回明文（原样回给企微）
   */
  verifyURL(signature, timestamp, nonce, echostr) {
    if (!this.verifySignature(signature, timestamp, nonce, echostr)) {
      throw new Error('URL 验证签名不匹配（Token/AESKey 与后台不一致？）');
    }
    const { msg, receiveId } = this.decrypt(echostr);
    if (this.receiveId && receiveId !== this.receiveId) {
      throw new Error(`receiveId 不匹配：期望 ${this.receiveId}，实际 ${receiveId}`);
    }
    return msg;
  }

  /**
   * 处理业务消息回调（POST）：从 XML 里取出 Encrypt，校验签名后解密
   * @param {string} signature msg_signature
   * @param {string} xmlBody    POST 请求体（<xml><Encrypt>...</Encrypt>...</xml>）
   * @returns {string} 解密后的明文 XML
   */
  decryptBody(signature, timestamp, nonce, xmlBody) {
    const m = xmlBody.match(/<Encrypt><!\[CDATA\[([\s\S]*?)\]\]><\/Encrypt>/) ||
              xmlBody.match(/<Encrypt>([\s\S]*?)<\/Encrypt>/);
    if (!m) throw new Error('回调体里没找到 <Encrypt>');
    const encrypt = m[1];
    if (!this.verifySignature(signature, timestamp, nonce, encrypt)) {
      throw new Error('消息回调签名不匹配');
    }
    const { msg, receiveId } = this.decrypt(encrypt);
    if (this.receiveId && receiveId !== this.receiveId) {
      throw new Error(`receiveId 不匹配：期望 ${this.receiveId}，实际 ${receiveId}`);
    }
    return msg;
  }
}

// 从一段 XML 里抓某个标签的文本（兼容 CDATA），够用即可，不引第三方 XML 库
export function pickTag(xml, tag) {
  const re = new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`);
  const m = xml.match(re);
  return m ? m[1] : null;
}

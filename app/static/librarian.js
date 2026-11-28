// 试听确认的交互约束：完整听完当前录音后，确认按钮才允许点击。
// 这是页面侧的防误操作；服务端仍以版本号 CAS 为最终防线。
document.addEventListener('DOMContentLoaded', function () {
  document.querySelectorAll('.listen').forEach(function (box) {
    var audio = box.querySelector('audio');
    var btn = box.querySelector('.confirm-btn');
    if (!audio || !btn) return;

    function reset() {
      btn.disabled = true;
      btn.textContent = '试听完整录音后确认';
    }

    audio.addEventListener('ended', function () {
      btn.disabled = false;
      btn.textContent = '确认这句（词 v' +
        box.closest('.card').querySelector('input[name=text_version]').value +
        ' · 录音 v' + audio.dataset.audioVersion + '）';
    });

    // 换了音频源（重新渲染/新录音）后必须重新完整试听。
    audio.addEventListener('emptied', reset);
    audio.addEventListener('loadstart', reset);
  });
});

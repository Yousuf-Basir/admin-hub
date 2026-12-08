define(['react', '@grafana/data', '@grafana/ui', '@grafana/runtime', 'rxjs'], function (React, data, ui, runtime, rxjs) {
  'use strict';
  var h = React.createElement;
  function App() {
    var _m = React.useState('Loading…'), msg = _m[0], setMsg = _m[1];
    React.useEffect(function () {
      rxjs.lastValueFrom(runtime.getBackendSrv().fetch({ url: 'api/plugin-proxy/yousufbasir-example-app/api/hello', showErrorAlert: false }))
        .then(function (r) { setMsg(r.data.message); }, function () { setMsg('Could not reach the example service'); });
    }, []);
    return h(runtime.PluginPage, null, h('p', null, msg));
  }
  return { plugin: new data.AppPlugin().setRootPage(App) };
});
